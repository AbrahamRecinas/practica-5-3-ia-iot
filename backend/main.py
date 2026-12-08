"""
Servicio auxiliar FastAPI independiente para Práctica 5.3: IA para IoT.
Escucha en 127.0.0.1:8001 detrás de Caddy HTTPS (/voice/*).

Responsabilidad única (SRP):
- Validar sesión JWT contra la API principal existente (/api/auth/me) sin tocar RDS.
- Validar límites de audio (<= 2 MB, <= 8 s, MIME permitido) completamente en RAM.
- Consultar Gemini o Groq mediante adaptadores intercambiables (DIP/OCP).
- Aplicar doble validación estricta y devolver únicamente una propuesta JSON validada.
- NUNCA ejecuta movimientos ni modifica las 21 APIs existentes ni MySQL RDS.
"""

from __future__ import annotations

import os
import time
from collections import defaultdict, deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from providers import (
    GeminiVoiceProvider,
    GroqVoiceProvider,
    ProviderError,
    ProviderRegistry,
    build_system_prompt,
    normalize_audio_mime,
)
from schemas import (
    CatalogCommand,
    DEFAULT_GRUA_12F_CATALOG,
    DEFAULT_SYNONYMS_BY_CODE,
    ProviderStatus,
    VoiceHealthResponse,
    VoiceInterpretResponse,
    validate_ai_proposal,
)


load_dotenv()


@dataclass(frozen=True)
class Settings:
    gemini_api_key: str
    gemini_model: str
    groq_api_key: str
    groq_stt_model: str
    groq_chat_model: str
    cors_origins: tuple[str, ...]
    main_api_base_url: str
    rate_limit_per_min: int
    ai_timeout_seconds: float
    max_audio_bytes: int
    max_audio_seconds: float

    @classmethod
    def from_env(cls) -> Settings:
        raw_origins = os.getenv(
            "CORS_ORIGINS",
            "https://abrahamrecinas.github.io,http://127.0.0.1:5500,http://localhost:5500",
        )
        origins = tuple(
            origin.strip().rstrip("/")
            for origin in raw_origins.split(",")
            if origin.strip()
        )
        return cls(
            gemini_api_key=os.getenv("GEMINI_API_KEY", "").strip(),
            gemini_model=os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip() or "gemini-3.5-flash-lite",
            groq_api_key=os.getenv("GROQ_API_KEY", "").strip(),
            groq_stt_model=os.getenv("GROQ_STT_MODEL", "whisper-large-v3-turbo").strip() or "whisper-large-v3-turbo",
            groq_chat_model=os.getenv("GROQ_CHAT_MODEL", "llama-3.3-70b-versatile").strip()
            or "llama-3.3-70b-versatile",
            cors_origins=origins,
            main_api_base_url=os.getenv("MAIN_API_BASE_URL", "https://grua-abraham.duckdns.org").strip().rstrip("/"),
            rate_limit_per_min=max(1, int(os.getenv("RATE_LIMIT_PER_MIN", "15"))),
            ai_timeout_seconds=max(1.0, float(os.getenv("AI_TIMEOUT_SECONDS", "20"))),
            max_audio_bytes=max(1024, int(os.getenv("MAX_AUDIO_BYTES", str(2 * 1024 * 1024)))),
            max_audio_seconds=max(1.0, float(os.getenv("MAX_AUDIO_SECONDS", "8"))),
        )


class InMemoryRateLimiter:
    """Limitador por ventana deslizante de 60 segundos por usuario/IP en memoria."""

    def __init__(self, max_requests: int, window_seconds: float = 60.0) -> None:
        self._max_requests = max_requests
        self._window_seconds = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def check(self, key: str) -> tuple[bool, int]:
        now = time.monotonic()
        bucket = self._hits[key]
        cutoff = now - self._window_seconds
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()

        if len(bucket) >= self._max_requests:
            retry_after = max(1, int(self._window_seconds - (now - bucket[0])))
            return False, retry_after

        bucket.append(now)
        return True, 0


class ActiveCatalogCache:
    """Caché breve en memoria del catálogo real de comandos por vehículo."""

    def __init__(self, ttl_seconds: float = 60.0) -> None:
        self._ttl = ttl_seconds
        self._entries: dict[int, tuple[float, tuple[CatalogCommand, ...]]] = {}

    def get(self, vehicle_id: int) -> tuple[CatalogCommand, ...] | None:
        entry = self._entries.get(vehicle_id)
        if not entry:
            return None
        expires_at, catalog = entry
        if time.monotonic() > expires_at:
            self._entries.pop(vehicle_id, None)
            return None
        return catalog

    def set(self, vehicle_id: int, catalog: tuple[CatalogCommand, ...]) -> None:
        self._entries[vehicle_id] = (time.monotonic() + self._ttl, catalog)


AuthVerifier = Callable[[str, str], Awaitable[dict[str, Any]]]
CatalogLoader = Callable[[int, str, str], Awaitable[tuple[CatalogCommand, ...]]]


async def verify_jwt_with_main_api(token: str, main_api_base_url: str) -> dict[str, Any]:
    """
    Valida el JWT real del operador consultando GET /api/auth/me de las 21 APIs en AWS.
    No consulta MySQL RDS directamente.
    """
    url = f"{main_api_base_url}/api/auth/me"
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(url, headers={"Authorization": f"Bearer {token}"})
    except httpx.TimeoutException as exc:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Tiempo de espera agotado validando la sesión con la API principal.",
        ) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="No se pudo verificar la sesión contra la API principal.",
        ) from exc

    if resp.status_code in (401, 403):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token JWT inválido o expirado. Inicia sesión nuevamente.",
        )
    if resp.status_code != 200:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Respuesta inesperada ({resp.status_code}) al validar sesión.",
        )

    try:
        data = resp.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="La API principal devolvió una respuesta no JSON al validar sesión.",
        ) from exc

    return data if isinstance(data, dict) else {"authenticated": True}


def _parse_remote_catalog_items(payload: Any) -> tuple[CatalogCommand, ...]:
    """Convierte la respuesta de /api/vehiculos/{id}/comandos en CatalogCommand inmutables."""
    if isinstance(payload, list):
        raw_items = payload
    elif isinstance(payload, dict):
        raw_items = (
            payload.get("comandos")
            or payload.get("items")
            or payload.get("data")
            or payload.get("capacidades")
            or []
        )
    else:
        return ()

    commands: list[CatalogCommand] = []
    seen_codes: set[int] = set()
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        if item.get("activo") is False or item.get("activo") == 0:
            continue
        code_raw = item.get("codigo_fisico")
        if code_raw is None:
            code_raw = item.get("codigo")
        if code_raw is None:
            code_raw = item.get("id_comando")
        if isinstance(code_raw, bool) or not isinstance(code_raw, int) or code_raw < 1:
            continue
        if code_raw in seen_codes:
            continue
        seen_codes.add(code_raw)

        nombre = str(item.get("nombre") or item.get("nombre_base") or f"Comando {code_raw}").strip()
        descripcion = str(item.get("descripcion") or "").strip()
        id_cmd = item.get("id_comando")
        id_cmd_int = id_cmd if isinstance(id_cmd, int) and not isinstance(id_cmd, bool) and id_cmd >= 1 else None
        permite_temp = bool(item.get("permite_temporizado", code_raw in {1, 2, 3, 4, 5, 6, 7, 8}))
        sinonimos = DEFAULT_SYNONYMS_BY_CODE.get(code_raw, (nombre.lower(),))

        commands.append(
            CatalogCommand(
                codigo_fisico=code_raw,
                id_comando=id_cmd_int,
                nombre=nombre,
                descripcion=descripcion,
                permite_temporizado=permite_temp,
                sinonimos=sinonimos,
            )
        )

    commands.sort(key=lambda c: c.codigo_fisico)
    return tuple(commands)


async def load_active_vehicle_catalog(
    vehicle_id: int,
    token: str,
    main_api_base_url: str,
) -> tuple[CatalogCommand, ...]:
    """
    Obtiene el catálogo activo real del vehículo desde la API principal usando el JWT del usuario.
    Si la consulta falla, utiliza el catálogo real verificado de MOD-GRUA-12F.
    """
    url = f"{main_api_base_url}/api/vehiculos/{vehicle_id}/comandos"
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.get(url, headers={"Authorization": f"Bearer {token}"})
        if resp.status_code == 200:
            parsed = _parse_remote_catalog_items(resp.json())
            if parsed:
                return parsed
    except Exception:
        pass

    return DEFAULT_GRUA_12F_CATALOG


def _extract_bearer_token(authorization: str | None) -> str:
    if not authorization:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Autenticación requerida: falta el encabezado Authorization: Bearer <JWT>.",
        )
    parts = authorization.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Formato de autenticación inválido. Usa Authorization: Bearer <JWT>.",
        )
    return parts[1].strip()


async def _read_upload_bounded(upload: UploadFile, max_bytes: int) -> bytes:
    """Lee el archivo de audio en memoria deteniéndose apenas supere max_bytes (sin escribir a disco)."""
    chunks: list[bytes] = []
    total = 0
    chunk_size = 64 * 1024

    while True:
        chunk = await upload.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"El archivo de audio excede el límite máximo permitido ({max_bytes // (1024 * 1024)} MB).",
            )
        chunks.append(chunk)

    await upload.close()
    data = b"".join(chunks)
    if not data:
        raise HTTPException(
            status_code=422,
            detail="El archivo de audio está vacío.",
        )
    return data


def create_app(
    *,
    settings: Settings | None = None,
    provider_registry: ProviderRegistry | None = None,
    auth_verifier: AuthVerifier | None = None,
    catalog_loader: CatalogLoader | None = None,
    rate_limiter: InMemoryRateLimiter | None = None,
) -> FastAPI:
    cfg = settings or Settings.from_env()
    registry = provider_registry or ProviderRegistry(
        {
            "gemini": GeminiVoiceProvider(api_key=cfg.gemini_api_key, model=cfg.gemini_model),
            "groq": GroqVoiceProvider(
                api_key=cfg.groq_api_key,
                stt_model=cfg.groq_stt_model,
                chat_model=cfg.groq_chat_model,
            ),
        }
    )
    verify_auth = auth_verifier or verify_jwt_with_main_api
    fetch_catalog = catalog_loader or load_active_vehicle_catalog
    limiter = rate_limiter or InMemoryRateLimiter(max_requests=cfg.rate_limit_per_min)
    catalog_cache = ActiveCatalogCache(ttl_seconds=60.0)

    app = FastAPI(
        title="Servicio Auxiliar IA de Voz — Práctica 5.3 IoT",
        description=(
            "Microservicio independiente (puerto 8001 detrás de Caddy HTTPS) que interpreta audio "
            "mediante Gemini o Groq y devuelve propuestas JSON validadas contra el catálogo real de MOD-GRUA-12F. "
            "No ejecuta comandos ni modifica las 21 APIs existentes ni RDS."
        ),
        version="1.0.0",
        docs_url="/voice/docs",
        openapi_url="/voice/openapi.json",
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cfg.cors_origins),
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "Accept"],
        max_age=600,
    )

    @app.get("/voice/health", response_model=VoiceHealthResponse, tags=["Diagnóstico"])
    async def voice_health() -> VoiceHealthResponse:
        providers_map = registry.all()
        gemini = providers_map.get("gemini")
        groq = providers_map.get("groq")
        return VoiceHealthResponse(
            status="ok",
            service="practica-5-3-voice-ai",
            providers={
                "gemini": ProviderStatus(
                    configured=bool(gemini and gemini.is_configured()),
                    model=getattr(gemini, "model", cfg.gemini_model),
                ),
                "groq": ProviderStatus(
                    configured=bool(groq and groq.is_configured()),
                    stt_model=getattr(groq, "stt_model", cfg.groq_stt_model),
                    chat_model=getattr(groq, "chat_model", cfg.groq_chat_model),
                ),
            },
            limits={
                "max_audio_bytes": cfg.max_audio_bytes,
                "max_audio_seconds": int(cfg.max_audio_seconds),
                "rate_limit_per_min": cfg.rate_limit_per_min,
                "ai_timeout_seconds": int(cfg.ai_timeout_seconds),
            },
            catalog_model="MOD-GRUA-12F",
            catalog_codes=[cmd.codigo_fisico for cmd in DEFAULT_GRUA_12F_CATALOG],
            timestamp=datetime.now(timezone.utc).isoformat(),
        )

    @app.post("/voice/interpret", response_model=VoiceInterpretResponse, tags=["Voz IA"])
    async def voice_interpret(
        request: Request,
        authorization: str | None = Header(default=None, alias="Authorization"),
        audio: UploadFile | None = File(default=None),
        provider: str = Form(default="gemini"),
        vehicle_id: int = Form(default=1),
        duration_seconds: float | None = Form(default=None),
        fallback_text: str | None = Form(default=None),
    ) -> VoiceInterpretResponse | JSONResponse:
        # 1. Validación estricta de autenticación contra la sesión real (JWT)
        token = _extract_bearer_token(authorization)
        user_profile = await verify_auth(token, cfg.main_api_base_url)

        # 2. Rate limiting en memoria por usuario autenticado + IP cliente
        client_ip = request.client.host if request.client else "unknown"
        user_id = user_profile.get("id_usuario") or user_profile.get("correo") or "anon"
        rate_key = f"{user_id}:{client_ip}"
        allowed, retry_after = limiter.check(rate_key)
        if not allowed:
            return JSONResponse(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                headers={"Retry-After": str(retry_after)},
                content={
                    "detail": (
                        "Límite local de solicitudes por minuto alcanzado para proteger tu cuota gratuita. "
                        f"Intenta nuevamente en {retry_after} s."
                    )
                },
            )

        # 3. Validar proveedor y parámetros básicos
        provider_key = (provider or "").strip().lower()
        ai_provider = registry.get(provider_key)
        if ai_provider is None:
            raise HTTPException(
                status_code=422,
                detail="Proveedor IA inválido. Valores permitidos: 'gemini' o 'groq'.",
            )

        if vehicle_id < 1:
            raise HTTPException(
                status_code=422,
                detail="El parámetro 'vehicle_id' debe ser un entero positivo.",
            )

        has_audio = audio is not None
        cleaned_fallback = (fallback_text or "").strip()
        has_fallback_text = bool(cleaned_fallback)

        if not has_audio and not has_fallback_text:
            raise HTTPException(
                status_code=422,
                detail="Debes enviar un archivo de audio o un texto de prueba en modo sin micrófono.",
            )

        # 4. Validar audio (duración <= 8 s, MIME permitido, tamaño <= 2 MB, solo RAM)
        audio_bytes: bytes | None = None
        normalized_mime = ""
        safe_filename = ""

        if has_audio and audio is not None:
            if duration_seconds is not None:
                if duration_seconds <= 0 or duration_seconds > cfg.max_audio_seconds:
                    raise HTTPException(
                        status_code=422,
                        detail=(
                            f"La duración del audio ({duration_seconds:.1f} s) excede el límite máximo "
                            f"de {cfg.max_audio_seconds:.0f} s."
                        ),
                    )
            try:
                normalized_mime, safe_filename = normalize_audio_mime(audio.content_type, audio.filename)
            except ValueError as exc:
                await audio.close()
                raise HTTPException(
                    status_code=422,
                    detail=str(exc),
                ) from exc

            audio_bytes = await _read_upload_bounded(audio, cfg.max_audio_bytes)
        else:
            if len(cleaned_fallback) > 240:
                raise HTTPException(
                    status_code=422,
                    detail="El texto de prueba excede el máximo permitido (240 caracteres).",
                )

        # 5. Cargar catálogo real activo del vehículo (con caché breve) e inyectarlo en el prompt
        catalog = catalog_cache.get(vehicle_id)
        if catalog is None:
            catalog = await fetch_catalog(vehicle_id, token, cfg.main_api_base_url)
            catalog_cache.set(vehicle_id, catalog)

        system_prompt = build_system_prompt(catalog)

        # 6. Consultar proveedor IA seleccionado midiendo latencia real
        started = time.perf_counter()
        try:
            if audio_bytes is not None:
                raw_proposal = await ai_provider.interpret_audio(
                    audio_bytes=audio_bytes,
                    mime_type=normalized_mime,
                    safe_filename=safe_filename,
                    system_prompt=system_prompt,
                    timeout_seconds=cfg.ai_timeout_seconds,
                )
            else:
                raw_proposal = await ai_provider.interpret_text(
                    text=cleaned_fallback,
                    system_prompt=system_prompt,
                    timeout_seconds=cfg.ai_timeout_seconds,
                )
        except ProviderError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc

        latency_ms = int((time.perf_counter() - started) * 1000)

        # 7. Doble validación independiente del resultado devuelto por el modelo IA
        validated = validate_ai_proposal(
            raw_proposal,
            catalog=catalog,
            proveedor=ai_provider.name,
            latencia_ms=latency_ms,
        )
        return validated

    return app


app = create_app()
