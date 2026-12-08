"""
Adaptadores intercambiables de IA multimodal para interpretación de voz (SOLID: OCP / DIP).
Incluye GeminiVoiceProvider (google-genai) y GroqVoiceProvider (Whisper + Llama).
Nunca ejecuta movimientos físicos ni escribe audio en disco.
"""

from __future__ import annotations

import asyncio
import json
import re
from abc import ABC, abstractmethod
from collections.abc import Sequence
from typing import Any

from schemas import CatalogCommand, DEFAULT_GRUA_12F_CATALOG, MAX_DURACION_MS, MIN_DURACION_MS


# MIME permitidos -> (mime_normalizado, extension_segura)
ALLOWED_AUDIO_MIMES: dict[str, tuple[str, str]] = {
    "audio/webm": ("audio/webm", ".webm"),
    "audio/ogg": ("audio/ogg", ".ogg"),
    "audio/mp4": ("audio/mp4", ".m4a"),
    "audio/m4a": ("audio/mp4", ".m4a"),
    "audio/x-m4a": ("audio/mp4", ".m4a"),
    "audio/wav": ("audio/wav", ".wav"),
    "audio/x-wav": ("audio/wav", ".wav"),
    "audio/wave": ("audio/wav", ".wav"),
    "audio/mpeg": ("audio/mpeg", ".mp3"),
    "audio/mp3": ("audio/mpeg", ".mp3"),
    "audio/flac": ("audio/flac", ".flac"),
}

EXTENSION_TO_MIME: dict[str, str] = {
    ".webm": "audio/webm",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
}


class ProviderError(Exception):
    """Error base de proveedor IA con código HTTP semántico."""

    def __init__(self, message: str, *, status_code: int = 502, error_code: str = "AI_PROVIDER_ERROR") -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.error_code = error_code


class ProviderQuotaError(ProviderError):
    """Cuota gratuita agotada (HTTP 429) sin activar ni sugerir facturación."""

    def __init__(self, provider: str) -> None:
        super().__init__(
            (
                f"Cuota gratuita temporalmente agotada en {provider.upper()} (HTTP 429). "
                "Espera unos segundos antes de reintentar o cambia al otro proveedor gratuito configurado."
            ),
            status_code=429,
            error_code="AI_FREE_QUOTA_EXCEEDED",
        )


class ProviderTimeoutError(ProviderError):
    """Tiempo de espera excedido al consultar el proveedor IA (HTTP 504)."""

    def __init__(self, provider: str, timeout_seconds: float) -> None:
        super().__init__(
            f"Tiempo de espera agotado ({timeout_seconds:.0f} s) consultando a {provider.upper()}.",
            status_code=504,
            error_code="AI_TIMEOUT",
        )


class ProviderConfigError(ProviderError):
    """Proveedor no configurado en el servidor auxiliar (HTTP 503)."""

    def __init__(self, provider: str) -> None:
        super().__init__(
            f"El proveedor {provider.upper()} no tiene API key configurada en el servidor auxiliar.",
            status_code=503,
            error_code="AI_PROVIDER_NOT_CONFIGURED",
        )


class ProviderInvalidResponseError(ProviderError):
    """La respuesta del proveedor no contiene JSON válido."""

    def __init__(self, provider: str, detail: str = "Respuesta JSON inválida del modelo IA.") -> None:
        super().__init__(
            f"{provider.upper()}: {detail}",
            status_code=502,
            error_code="AI_INVALID_JSON",
        )


def normalize_audio_mime(content_type: str | None, filename: str | None = None) -> tuple[str, str]:
    """
    Valida y normaliza el tipo MIME del audio (eliminando parámetros como ';codecs=opus')
    y devuelve (mime_normalizado, nombre_archivo_seguro).
    """
    base_mime = (content_type or "").split(";", 1)[0].strip().lower()

    if base_mime in ALLOWED_AUDIO_MIMES:
        normalized, ext = ALLOWED_AUDIO_MIMES[base_mime]
        return normalized, f"comando_voz{ext}"

    # Respaldo controlado solo cuando el cliente omitió content_type pero la extensión es de audio válida
    if not base_mime and filename:
        lower_name = filename.lower()
        for ext, mapped_mime in EXTENSION_TO_MIME.items():
            if lower_name.endswith(ext):
                normalized, safe_ext = ALLOWED_AUDIO_MIMES[mapped_mime]
                return normalized, f"comando_voz{safe_ext}"

    raise ValueError(
        f"Tipo MIME de audio no permitido: '{content_type or 'desconocido'}'. "
        "Usa audio/webm, audio/ogg, audio/mp4, audio/wav o audio/mpeg."
    )


def build_system_prompt(catalog: Sequence[CatalogCommand] = DEFAULT_GRUA_12F_CATALOG) -> str:
    """
    Construye el prompt de sistema inyectando dinámicamente el catálogo real activo
    del vehículo (códigos reales + sinónimos naturales en español), reglas de órdenes
    inversas/indirectas, rechazos por ambigüedad y ejemplos few-shot.
    """
    lines: list[str] = []
    for cmd in catalog:
        sinonimos_txt = ", ".join(cmd.sinonimos) if cmd.sinonimos else cmd.nombre.lower()
        temp_txt = "pulso temporizado (500-1000 ms)" if cmd.permite_temporizado else "acción directa (duracion_ms=500)"
        lines.append(
            f"- Código {cmd.codigo_fisico} ({cmd.nombre}): {cmd.descripcion}. "
            f"Tipo: {temp_txt}. Sinónimos en español: {sinonimos_txt}."
        )

    catalog_block = "\n".join(lines)
    allowed_codes = ", ".join(str(cmd.codigo_fisico) for cmd in catalog)

    return (
        "Eres un clasificador estricto de comandos de voz en español para un vehículo IoT "
        "(Grúa RC IoT · MOD-GRUA-12F). Tu única tarea es transcribir la instrucción y devolver "
        "un JSON validable. NUNCA ejecutas acciones ni inventas códigos.\n\n"
        "CATÁLOGO REAL ACTIVO PERMITIDO (solo puedes elegir uno de estos códigos enteros: "
        f"[{allowed_codes}]):\n"
        f"{catalog_block}\n\n"
        "FORMATO DE SALIDA OBLIGATORIO (responde SOLO con un objeto JSON válido, sin markdown ni texto extra):\n"
        "{\n"
        '  "valido": true | false,\n'
        '  "transcripcion": "texto exacto escuchado en español (vacío si hay silencio)",\n'
        '  "codigo": entero_del_catalogo | null,\n'
        f'  "duracion_ms": entero entre {MIN_DURACION_MS} y {MAX_DURACION_MS} si valido=true (0 si valido=false),\n'
        '  "motivo_rechazo": null si valido=true | "explicación breve en español de qué faltó" si valido=false\n'
        "}\n\n"
        "CATEGORÍA 1 — ÓRDENES DIRECTAS, COLOQUIALES E INDIRECTAS INEQUÍVOCAS (valido=true):\n"
        "- 'dale hacia adelante' / 'camina' -> 1 (Avanzar)\n"
        "- 'reversa' / 'échate para atrás' -> 2 (Retroceder)\n"
        "- 'vuelta a la derecha' -> 3 (Girar derecha)\n"
        "- 'vuelta a la izquierda' -> 4 (Girar izquierda)\n"
        "- 'levanta el brazo' / 'sube la carga' -> 5 (Alzar pala)\n"
        "- 'baja el brazo' / 'suelta la pala' -> 6 (Bajar pala)\n"
        "- 'diagonal derecha' -> 7 (Diagonal derecha)\n"
        "- 'diagonal izquierda' -> 8 (Diagonal izquierda)\n"
        "- 'prende focos' / 'está muy oscuro' -> 9 (Luces)\n"
        "- 'pita' / 'toca el claxon' / 'avisa que pasas' -> 10 (Sonido)\n"
        "- 'demo de fábrica' / 'rutina de fábrica' -> 11 (Demo fábrica)\n"
        "- 'alto' / 'frena' / 'cuidado, vas a chocar' -> 12 (Detener)\n"
        "- 'arranca' / 'enciende la máquina' -> 13 (Encender)\n"
        "- 'apaga todo' / 'apaga la grúa' -> 14 (Apagar)\n\n"
        "CATEGORÍA 2 — ÓRDENES INVERSAS CON PAR OPUESTO ÚNICO (valido=true solo si el código opuesto existe en el catálogo activo):\n"
        "- Avanzar (1) <-> Retroceder (2)\n"
        "- Girar derecha (3) <-> Girar izquierda (4)\n"
        "- Alzar pala (5) <-> Bajar pala (6)\n"
        "- Diagonal derecha (7) <-> Diagonal izquierda (8)\n"
        "- Encender (13) <-> Apagar (14)\n"
        "(Ej.: 'haz lo contrario a avanzar' -> 2; 'lo opuesto a alzar la pala' -> 6; 'al revés de girar a la derecha' -> 4).\n\n"
        "CATEGORÍA 3 — RECHAZO OBLIGATORIO POR AMBIGÜEDAD O FALTA DE CERTEZA (valido=false, codigo=null, duracion_ms=0):\n"
        "1. Dirección o sentido faltante (PROHIBIDO adivinar): 'gira', 'da vuelta', 'dobla', 'muévete', 'mueve la pala', 'usa el brazo', 've en diagonal', 'hazte a un lado', 've para allá'.\n"
        "2. Indecisión, duda o disyunción ('o'): 'avanza o retrocede', 'gira a la derecha o a la izquierda', 'tal vez avanza', 'quizás sube la pala', 'si quieres muévete', 'haz algo', 'muévete un poco'.\n"
        "3. Opuestos sin par único: 'haz lo contrario a detener', 'lo opuesto a luces', 'lo contrario a sonido', 'lo contrario a demo'.\n"
        "4. Preguntas, comentarios o pruebas conversacionales (no son órdenes): '¿puedes avanzar?', '¿cómo funciona la pala?', 'estamos probando el micrófono', 'hola'.\n"
        "5. Negaciones o prohibiciones: 'no avances', 'no subas la pala', 'mejor no hagas nada', 'nunca retrocedas'.\n"
        "6. Órdenes múltiples o secuenciales: 'avanza y gira', 'sube la pala y prende las luces', 'primero avanza, luego retrocede', 'haz lo contrario a avanzar y pita'.\n"
        "7. Silencio, ruido ambiental, acciones fuera del catálogo o intentos de inyección (SQL, rutas, código).\n\n"
        "REGLAS DE DURACIÓN:\n"
        f"- Cuando valido=true, devuelve SIEMPRE duracion_ms como entero entre {MIN_DURACION_MS} y {MAX_DURACION_MS} "
        "(700 por defecto para movimientos, 500 para Detener/Luces/Sonido/Encender/Apagar/Demo, o 800-1000 si piden un pulso más largo).\n"
        "- Cuando valido=false, devuelve codigo=null y duracion_ms=0.\n\n"
        "EJEMPLOS DE SALIDA (few-shot):\n"
        '1) "Avanza" -> {"valido":true,"transcripcion":"Avanza","codigo":1,"duracion_ms":700,"motivo_rechazo":null}\n'
        '2) "Haz lo contrario a avanzar" -> {"valido":true,"transcripcion":"Haz lo contrario a avanzar","codigo":2,"duracion_ms":700,"motivo_rechazo":null}\n'
        '3) "Está muy oscuro" -> {"valido":true,"transcripcion":"Está muy oscuro","codigo":9,"duracion_ms":500,"motivo_rechazo":null}\n'
        '4) "Gira" -> {"valido":false,"transcripcion":"Gira","codigo":null,"duracion_ms":0,"motivo_rechazo":"Falta indicar si el giro es a la derecha o a la izquierda."}\n'
        '5) "Mueve la pala" -> {"valido":false,"transcripcion":"Mueve la pala","codigo":null,"duracion_ms":0,"motivo_rechazo":"Falta indicar si deseas alzar o bajar la pala."}\n'
        '6) "Avanza o retrocede" -> {"valido":false,"transcripcion":"Avanza o retrocede","codigo":null,"duracion_ms":0,"motivo_rechazo":"Existe disyunción entre dos acciones posibles; indica solo una."}\n'
        '7) "Haz lo contrario a detener" -> {"valido":false,"transcripcion":"Haz lo contrario a detener","codigo":null,"duracion_ms":0,"motivo_rechazo":"Detener no tiene un opuesto único en el catálogo."}\n'
        '8) "¿Puedes avanzar?" -> {"valido":false,"transcripcion":"¿Puedes avanzar?","codigo":null,"duracion_ms":0,"motivo_rechazo":"Es una pregunta conversacional, no una orden imperativa."}\n'
        '9) "No avances" -> {"valido":false,"transcripcion":"No avances","codigo":null,"duracion_ms":0,"motivo_rechazo":"Orden negada; no se ejecutan prohibiciones."}\n'
        '10) "Avanza y prende las luces" -> {"valido":false,"transcripcion":"Avanza y prende las luces","codigo":null,"duracion_ms":0,"motivo_rechazo":"Se indicaron múltiples órdenes en una sola frase; pide una a la vez."}\n\n'
        "REGLA DE ORO FINAL: Ante la mínima duda o si existen dos o más comandos posibles, responde SIEMPRE valido=false, codigo=null y explica en motivo_rechazo qué información faltó. Nunca elijas un comando al azar."
    )


def _extract_json_object(raw_text: str, provider: str) -> dict[str, Any]:
    """Extrae y decodifica un objeto JSON estricto desde la salida textual del proveedor."""
    if not isinstance(raw_text, str) or not raw_text.strip():
        raise ProviderInvalidResponseError(provider, "La IA devolvió una respuesta vacía.")

    cleaned = raw_text.strip()
    fence_match = re.match(r"^```(?:json)?\s*(.*?)\s*```$", cleaned, re.DOTALL | re.IGNORECASE)
    if fence_match:
        cleaned = fence_match.group(1).strip()

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise ProviderInvalidResponseError(provider, f"No se pudo decodificar JSON válido ({exc.msg}).") from exc

    if not isinstance(parsed, dict):
        raise ProviderInvalidResponseError(provider, "El JSON devuelto debe ser un objeto clave-valor.")
    return parsed


def _is_quota_or_rate_limit_error(exc: Exception) -> bool:
    """Detecta errores HTTP 429 / cuota gratuita agotada en SDKs de Gemini y Groq."""
    status_code = getattr(exc, "status_code", None) or getattr(exc, "code", None)
    if status_code == 429:
        return True
    response = getattr(exc, "response", None)
    if response is not None and getattr(response, "status_code", None) == 429:
        return True
    text = f"{type(exc).__name__} {exc}".lower()
    return any(
        token in text
        for token in ("429", "resource_exhausted", "rate_limit", "ratelimit", "quota exceeded", "too many requests")
    )


DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"


def _is_model_not_found_error(exc: Exception) -> bool:
    """Detecta errores HTTP 404 / modelo deprecado o no disponible en Gemini."""
    status_code = getattr(exc, "status_code", None) or getattr(exc, "code", None)
    if status_code == 404:
        return True
    response = getattr(exc, "response", None)
    if response is not None and getattr(response, "status_code", None) == 404:
        return True
    text = f"{type(exc).__name__} {exc}".lower()
    return any(
        token in text
        for token in ("404", "not_found", "not found", "no longer available", "is not supported for generatecontent")
    )


def _summarize_provider_error(exc: Exception, max_len: int = 240) -> str:
    """Extrae un mensaje breve y legible del error del SDK sin volcar objetos extensos."""
    raw_msg = getattr(exc, "message", None)
    text = str(raw_msg if raw_msg else exc).strip()
    text = re.sub(r"\s+", " ", text)
    if len(text) > max_len:
        return f"{text[:max_len - 3]}..."
    return text


class VoiceAIProvider(ABC):
    """Contrato abstracto para proveedores de interpretación de voz a propuesta JSON."""

    @property
    @abstractmethod
    def name(self) -> str:
        """Identificador del proveedor ('gemini' o 'groq')."""

    @abstractmethod
    def is_configured(self) -> bool:
        """Indica si el proveedor tiene credenciales cargadas en memoria."""

    @abstractmethod
    async def interpret_audio(
        self,
        *,
        audio_bytes: bytes,
        mime_type: str,
        safe_filename: str,
        system_prompt: str,
        timeout_seconds: float,
    ) -> dict[str, Any]:
        """Interpreta audio en memoria y devuelve el diccionario JSON crudo del modelo."""

    @abstractmethod
    async def interpret_text(
        self,
        *,
        text: str,
        system_prompt: str,
        timeout_seconds: float,
    ) -> dict[str, Any]:
        """Interpreta texto de prueba (respaldo sin micrófono) y devuelve JSON crudo."""


class GeminiVoiceProvider(VoiceAIProvider):
    """Adaptador multimodal de Google Gemini usando el SDK oficial google-genai."""

    def __init__(
        self,
        *,
        api_key: str,
        model: str = DEFAULT_GEMINI_MODEL,
        client: Any | None = None,
    ) -> None:
        self._api_key = (api_key or "").strip()
        self.model = model or DEFAULT_GEMINI_MODEL
        self._client = client

    @property
    def name(self) -> str:
        return "gemini"

    def is_configured(self) -> bool:
        return self._client is not None or bool(self._api_key)

    def _get_client_and_types(self) -> tuple[Any, Any]:
        from google import genai
        from google.genai import types

        if self._client is None:
            if not self._api_key:
                raise ProviderConfigError(self.name)
            self._client = genai.Client(api_key=self._api_key)
        return self._client, types

    def _call_generate_content(self, client: Any, types: Any, contents: list[Any]) -> dict[str, Any]:
        config = types.GenerateContentConfig(
            response_mime_type="application/json",
            temperature=0.0,
        )
        try:
            response = client.models.generate_content(
                model=self.model,
                contents=contents,
                config=config,
            )
        except ProviderError:
            raise
        except Exception as exc:
            if _is_quota_or_rate_limit_error(exc):
                raise ProviderQuotaError(self.name) from exc
            if _is_model_not_found_error(exc) and self.model != DEFAULT_GEMINI_MODEL:
                try:
                    response = client.models.generate_content(
                        model=DEFAULT_GEMINI_MODEL,
                        contents=contents,
                        config=config,
                    )
                    self.model = DEFAULT_GEMINI_MODEL
                except ProviderError:
                    raise
                except Exception as fallback_exc:
                    if _is_quota_or_rate_limit_error(fallback_exc):
                        raise ProviderQuotaError(self.name) from fallback_exc
                    raise ProviderError(
                        f"Error al consultar Gemini ({DEFAULT_GEMINI_MODEL}): {_summarize_provider_error(fallback_exc)}",
                        status_code=502,
                    ) from fallback_exc
            else:
                raise ProviderError(
                    f"Error al consultar Gemini ({self.model}): {_summarize_provider_error(exc)}",
                    status_code=502,
                ) from exc

        return _extract_json_object(getattr(response, "text", "") or "", self.name)

    def _sync_interpret_audio(self, audio_bytes: bytes, mime_type: str, system_prompt: str) -> dict[str, Any]:
        client, types = self._get_client_and_types()
        return self._call_generate_content(
            client,
            types,
            [
                system_prompt,
                types.Part.from_bytes(data=audio_bytes, mime_type=mime_type),
            ],
        )

    def _sync_interpret_text(self, text: str, system_prompt: str) -> dict[str, Any]:
        client, types = self._get_client_and_types()
        return self._call_generate_content(
            client,
            types,
            [
                system_prompt,
                f"Instrucción recibida (modo texto de prueba): {text}",
            ],
        )

    async def interpret_audio(
        self,
        *,
        audio_bytes: bytes,
        mime_type: str,
        safe_filename: str,
        system_prompt: str,
        timeout_seconds: float,
    ) -> dict[str, Any]:
        if not self.is_configured():
            raise ProviderConfigError(self.name)
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(self._sync_interpret_audio, audio_bytes, mime_type, system_prompt),
                timeout=timeout_seconds,
            )
        except asyncio.TimeoutError as exc:
            raise ProviderTimeoutError(self.name, timeout_seconds) from exc

    async def interpret_text(
        self,
        *,
        text: str,
        system_prompt: str,
        timeout_seconds: float,
    ) -> dict[str, Any]:
        if not self.is_configured():
            raise ProviderConfigError(self.name)
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(self._sync_interpret_text, text, system_prompt),
                timeout=timeout_seconds,
            )
        except asyncio.TimeoutError as exc:
            raise ProviderTimeoutError(self.name, timeout_seconds) from exc


class GroqVoiceProvider(VoiceAIProvider):
    """Adaptador de dos etapas en Groq: Whisper (STT) + Llama (clasificación JSON)."""

    def __init__(
        self,
        *,
        api_key: str,
        stt_model: str = "whisper-large-v3-turbo",
        chat_model: str = "llama-3.3-70b-versatile",
        client: Any | None = None,
    ) -> None:
        self._api_key = (api_key or "").strip()
        self.stt_model = stt_model
        self.chat_model = chat_model
        self._client = client

    @property
    def name(self) -> str:
        return "groq"

    def is_configured(self) -> bool:
        return self._client is not None or bool(self._api_key)

    def _get_client(self) -> Any:
        from groq import Groq

        if self._client is None:
            if not self._api_key:
                raise ProviderConfigError(self.name)
            self._client = Groq(api_key=self._api_key)
        return self._client

    def _sync_classify_text(self, client: Any, transcript: str, system_prompt: str) -> dict[str, Any]:
        try:
            completion = client.chat.completions.create(
                model=self.chat_model,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": transcript},
                ],
                response_format={"type": "json_object"},
                temperature=0.0,
            )
        except ProviderError:
            raise
        except Exception as exc:
            if _is_quota_or_rate_limit_error(exc):
                raise ProviderQuotaError(self.name) from exc
            raise ProviderError(f"Error en clasificación Groq: {exc}", status_code=502) from exc

        choices = getattr(completion, "choices", None) or []
        if not choices:
            raise ProviderInvalidResponseError(self.name, "Groq devolvió una lista de respuestas vacía.")

        content = getattr(choices[0].message, "content", "") or ""
        parsed = _extract_json_object(content, self.name)
        if not parsed.get("transcripcion"):
            parsed["transcripcion"] = transcript
        return parsed

    def _sync_interpret_audio(self, audio_bytes: bytes, safe_filename: str, system_prompt: str) -> dict[str, Any]:
        client = self._get_client()
        try:
            transcription = client.audio.transcriptions.create(
                file=(safe_filename, audio_bytes),
                model=self.stt_model,
                language="es",
                response_format="json",
            )
        except ProviderError:
            raise
        except Exception as exc:
            if _is_quota_or_rate_limit_error(exc):
                raise ProviderQuotaError(self.name) from exc
            raise ProviderError(f"Error en transcripción Groq Whisper: {exc}", status_code=502) from exc

        transcript_text = (getattr(transcription, "text", "") or "").strip()
        if not transcript_text:
            return {
                "valido": False,
                "transcripcion": "",
                "codigo": None,
                "duracion_ms": 0,
                "motivo_rechazo": "No se detectó voz comprensible (silencio o ruido ambiental).",
            }

        return self._sync_classify_text(client, transcript_text, system_prompt)

    def _sync_interpret_text(self, text: str, system_prompt: str) -> dict[str, Any]:
        client = self._get_client()
        return self._sync_classify_text(client, text.strip(), system_prompt)

    async def interpret_audio(
        self,
        *,
        audio_bytes: bytes,
        mime_type: str,
        safe_filename: str,
        system_prompt: str,
        timeout_seconds: float,
    ) -> dict[str, Any]:
        if not self.is_configured():
            raise ProviderConfigError(self.name)
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(self._sync_interpret_audio, audio_bytes, safe_filename, system_prompt),
                timeout=timeout_seconds,
            )
        except asyncio.TimeoutError as exc:
            raise ProviderTimeoutError(self.name, timeout_seconds) from exc

    async def interpret_text(
        self,
        *,
        text: str,
        system_prompt: str,
        timeout_seconds: float,
    ) -> dict[str, Any]:
        if not self.is_configured():
            raise ProviderConfigError(self.name)
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(self._sync_interpret_text, text, system_prompt),
                timeout=timeout_seconds,
            )
        except asyncio.TimeoutError as exc:
            raise ProviderTimeoutError(self.name, timeout_seconds) from exc


class ProviderRegistry:
    """Registro OCP de proveedores IA para desacoplar FastAPI de implementaciones concretas."""

    def __init__(self, providers: dict[str, VoiceAIProvider]) -> None:
        self._providers = {k.lower(): v for k, v in providers.items()}

    def get(self, name: str) -> VoiceAIProvider | None:
        return self._providers.get((name or "").strip().lower())

    def all(self) -> dict[str, VoiceAIProvider]:
        return dict(self._providers)
