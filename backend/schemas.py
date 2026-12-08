"""
Esquemas Pydantic v2 y validador determinista de seguridad para propuestas de voz IA.
Aplica doble validación independiente del proveedor IA contra el catálogo real de MOD-GRUA-12F.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


MIN_DURACION_MS = 500
MAX_DURACION_MS = 1000
STOP_PHYSICAL_CODE = 12

ProviderName = Literal["gemini", "groq"]


class CatalogCommand(BaseModel):
    """Representa una capacidad o comando real activo del vehículo."""

    model_config = ConfigDict(frozen=True)

    codigo_fisico: int = Field(..., ge=1)
    id_comando: int | None = Field(default=None, ge=1)
    nombre: str = Field(..., min_length=1, max_length=80)
    descripcion: str = Field(default="", max_length=255)
    permite_temporizado: bool = Field(default=False)
    sinonimos: tuple[str, ...] = Field(default_factory=tuple)


# Catálogo real verificado desde GET https://grua-abraham.duckdns.org/api/public/modelos
# Modelo ID 1: MOD-GRUA-12F ("Grúa RC IoT 12 Funciones")
DEFAULT_GRUA_12F_CATALOG: tuple[CatalogCommand, ...] = (
    CatalogCommand(
        codigo_fisico=1,
        id_comando=1,
        nombre="Avanzar",
        descripcion="Desplazamiento hacia adelante",
        permite_temporizado=True,
        sinonimos=("avanza", "avanzar", "adelante", "hacia adelante", "ve hacia adelante", "camina adelante"),
    ),
    CatalogCommand(
        codigo_fisico=2,
        id_comando=2,
        nombre="Retroceder",
        descripcion="Desplazamiento hacia atrás",
        permite_temporizado=True,
        sinonimos=("retrocede", "retroceder", "atrás", "hacia atrás", "reversa", "da reversa"),
    ),
    CatalogCommand(
        codigo_fisico=3,
        id_comando=3,
        nombre="Girar derecha",
        descripcion="Rotación de plataforma a la derecha",
        permite_temporizado=True,
        sinonimos=("gira derecha", "girar derecha", "gira a la derecha", "vuelta a la derecha", "derecha"),
    ),
    CatalogCommand(
        codigo_fisico=4,
        id_comando=4,
        nombre="Girar izquierda",
        descripcion="Rotación de plataforma a la izquierda",
        permite_temporizado=True,
        sinonimos=("gira izquierda", "girar izquierda", "gira a la izquierda", "vuelta a la izquierda", "izquierda"),
    ),
    CatalogCommand(
        codigo_fisico=5,
        id_comando=5,
        nombre="Alzar pala",
        descripcion="Elevación del brazo / pala mecánica",
        permite_temporizado=True,
        sinonimos=("alza la pala", "alzar pala", "sube la pala", "subir pala", "sube el brazo", "eleva el brazo", "levanta la pala"),
    ),
    CatalogCommand(
        codigo_fisico=6,
        id_comando=6,
        nombre="Bajar pala",
        descripcion="Descenso del brazo / pala mecánica",
        permite_temporizado=True,
        sinonimos=("baja la pala", "bajar pala", "baja el brazo", "desciende la pala", "descender brazo"),
    ),
    CatalogCommand(
        codigo_fisico=7,
        id_comando=7,
        nombre="Diagonal derecha",
        descripcion="Avance en diagonal hacia la derecha",
        permite_temporizado=True,
        sinonimos=("diagonal derecha", "avanza en diagonal derecha", "diagonal a la derecha"),
    ),
    CatalogCommand(
        codigo_fisico=8,
        id_comando=8,
        nombre="Diagonal izquierda",
        descripcion="Avance en diagonal hacia la izquierda",
        permite_temporizado=True,
        sinonimos=("diagonal izquierda", "avanza en diagonal izquierda", "diagonal a la izquierda"),
    ),
    CatalogCommand(
        codigo_fisico=9,
        id_comando=9,
        nombre="Luces",
        descripcion="Activación/desactivación de luces LED",
        permite_temporizado=False,
        sinonimos=("luces", "enciende luces", "prender luces", "activa las luces", "apaga luces", "faros"),
    ),
    CatalogCommand(
        codigo_fisico=10,
        id_comando=10,
        nombre="Sonido",
        descripcion="Activación de claxon / sonido",
        permite_temporizado=False,
        sinonimos=("sonido", "claxon", "toca el claxon", "pita", "bocina", "activa el sonido"),
    ),
    CatalogCommand(
        codigo_fisico=11,
        id_comando=11,
        nombre="Demo fábrica",
        descripcion="Disparo de rutina de demostración fábrica",
        permite_temporizado=False,
        sinonimos=("demo fábrica", "demo de fábrica", "rutina de fábrica", "modo demostración"),
    ),
    CatalogCommand(
        codigo_fisico=12,
        id_comando=12,
        nombre="Detener",
        descripcion="Paro general de emergencia (prioridad abs)",
        permite_temporizado=False,
        sinonimos=("detener", "detente", "alto", "para", "parar", "stop", "paro de emergencia", "frena"),
    ),
    CatalogCommand(
        codigo_fisico=13,
        id_comando=13,
        nombre="Encender",
        descripcion="Encendido principal de electrónica",
        permite_temporizado=False,
        sinonimos=("encender", "enciende la grúa", "prender vehículo", "encendido principal"),
    ),
    CatalogCommand(
        codigo_fisico=14,
        id_comando=14,
        nombre="Apagar",
        descripcion="Apagado principal de electrónica",
        permite_temporizado=False,
        sinonimos=("apagar", "apaga la grúa", "apagado principal"),
    ),
)

DEFAULT_SYNONYMS_BY_CODE: dict[int, tuple[str, ...]] = {
    cmd.codigo_fisico: cmd.sinonimos for cmd in DEFAULT_GRUA_12F_CATALOG
}


class VoiceInterpretResponse(BaseModel):
    """Contrato estricto de respuesta del servicio auxiliar POST /voice/interpret."""

    model_config = ConfigDict(extra="forbid")

    valido: bool
    transcripcion: str
    codigo: int | str | None = None
    duracion_ms: int = Field(..., ge=0)
    motivo_rechazo: str | None = None
    proveedor: str
    latencia_ms: int = Field(..., ge=0)
    nombre_comando: str | None = None


class ProviderStatus(BaseModel):
    configured: bool
    model: str | None = None
    stt_model: str | None = None
    chat_model: str | None = None


class VoiceHealthResponse(BaseModel):
    status: Literal["ok"]
    service: str
    providers: dict[str, ProviderStatus]
    limits: dict[str, int]
    catalog_model: str
    catalog_codes: list[int]
    timestamp: str


# --- Reglas deterministas de rechazo (independientes del LLM) ---

_NEGATION_RE = re.compile(
    r"\b(no|nunca|jamas|tampoco|evita|prohibido|sin|nada de|deja de)\b",
    re.IGNORECASE,
)

_SEQUENTIAL_MULTI_RE = re.compile(
    r"\b(y luego|despues|luego|primero|tambien|ademas|seguido de|a continuacion|mientras)\b",
    re.IGNORECASE,
)

_AMBIGUOUS_RE = re.compile(
    r"\b(un poco|poquito|muevete|haz algo|por ahi|para alla|para aca|como quieras|cualquier cosa|mas o menos|algo asi)\b",
    re.IGNORECASE,
)

_INJECTION_RE = re.compile(
    r"(\b(select|insert|update|delete|drop|alter|union|truncate|exec)\b\s+.*?\b(from|table|into|where|database|users)\b"
    r"|--|;|\bor\s+1\s*=\s*1\b|\.\./|\.\.\\|/etc/|/bin/|c:\\|<script|</script|javascript:|__import__|\beval\s*\()",
    re.IGNORECASE,
)

# Patrones de intención por cláusula para detectar órdenes compuestas (ej. "avanza y sube el brazo")
_INTENT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("diagonal_derecha", re.compile(r"\bdiagonal\b.*\bderech", re.IGNORECASE)),
    ("diagonal_izquierda", re.compile(r"\bdiagonal\b.*\bizquierd", re.IGNORECASE)),
    ("luces", re.compile(r"\b(luces|luz|faros|leds?)\b", re.IGNORECASE)),
    ("sonido", re.compile(r"\b(sonido|claxon|bocina|pita|pitar|pitido)\b", re.IGNORECASE)),
    ("demo", re.compile(r"\b(demo|demostracion|rutina)\b", re.IGNORECASE)),
    ("alzar_pala", re.compile(r"\b(alza|alzar|sube|subir|eleva|elevar|levanta|levantar)\b", re.IGNORECASE)),
    ("bajar_pala", re.compile(r"\b(baja|bajar|desciende|descender)\b", re.IGNORECASE)),
    ("avanzar", re.compile(r"\b(avanza|avanzar|adelante)\b", re.IGNORECASE)),
    ("retroceder", re.compile(r"\b(retrocede|retroceder|atras|reversa)\b", re.IGNORECASE)),
    ("girar_derecha", re.compile(r"\b(gira|girar|vuelta|rota|rotar|derecha)\b", re.IGNORECASE)),
    ("girar_izquierda", re.compile(r"\b(gira|girar|vuelta|rota|rotar|izquierda)\b", re.IGNORECASE)),
    ("detener", re.compile(r"\b(deten|detener|detente|alto|para|parar|stop|frena|frenar)\b", re.IGNORECASE)),
    ("encender", re.compile(r"\b(enciende|encender|prende|prender|encendido)\b", re.IGNORECASE)),
    ("apagar", re.compile(r"\b(apaga|apagar|apagado)\b", re.IGNORECASE)),
)


def _normalize_spanish_text(text: str) -> str:
    """Normaliza a minúsculas sin acentos conservando letras y dígitos para reglas de seguridad."""
    decomposed = unicodedata.normalize("NFD", text)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    return re.sub(r"\s+", " ", stripped).strip().lower()


def _detect_clause_intent(clause: str) -> str | None:
    """Identifica la intención principal de una cláusula individual."""
    if not clause:
        return None
    # Evaluar primero combinaciones específicas (diagonal, luces, sonido)
    if re.search(r"\bdiagonal\b", clause):
        if re.search(r"\bderech", clause):
            return "diagonal_derecha"
        if re.search(r"\bizquierd", clause):
            return "diagonal_izquierda"
    if re.search(r"\b(luces|luz|faros|leds?)\b", clause):
        return "luces"
    if re.search(r"\b(sonido|claxon|bocina|pita|pitar|pitido)\b", clause):
        return "sonido"
    if re.search(r"\b(demo|demostracion|rutina)\b", clause):
        return "demo"
    if re.search(r"\b(alza|alzar|sube|subir|eleva|elevar|levanta|levantar)\b", clause):
        return "alzar_pala"
    if re.search(r"\b(baja|bajar|desciende|descender)\b", clause):
        return "bajar_pala"
    if re.search(r"\b(avanza|avanzar|adelante)\b", clause):
        return "avanzar"
    if re.search(r"\b(retrocede|retroceder|atras|reversa)\b", clause):
        return "retroceder"
    if re.search(r"\bderech", clause):
        return "girar_derecha"
    if re.search(r"\bizquierd", clause):
        return "girar_izquierda"
    if re.search(r"\b(deten|detener|detente|alto|para|parar|stop|frena|frenar)\b", clause):
        return "detener"
    if re.search(r"\b(enciende|encender|prende|prender|encendido)\b", clause):
        return "encender"
    if re.search(r"\b(apaga|apagar|apagado)\b", clause):
        return "apagar"
    return None


def _is_multi_command(normalized_text: str) -> bool:
    """Detecta órdenes múltiples en una sola frase (ej. 'avanza y sube el brazo')."""
    if _SEQUENTIAL_MULTI_RE.search(normalized_text):
        return True

    clauses = [
        part.strip()
        for part in re.split(r"\s+\by\b\s+|\s+\be\b\s+|,|;", normalized_text)
        if part.strip()
    ]
    if len(clauses) >= 2:
        intents = {_detect_clause_intent(c) for c in clauses}
        intents.discard(None)
        if len(intents) >= 2:
            return True
        # Incluso si repite dos acciones separadas por 'y' con verbos explícitos
        clause_hits = [c for c in clauses if _detect_clause_intent(c) is not None]
        if len(clause_hits) >= 2:
            return True

    # También detectar dos acciones distintas pegadas sin conector (ej. "avanza retrocede")
    non_diag_text = re.sub(r"\bdiagonal\s+(a\s+la\s+)?(derecha|izquierda)\b", "", normalized_text)
    non_light_text = re.sub(r"\b(enciende|prender|prende|apaga|apagar)\s+(las\s+)?(luces|faros)\b", "luces", non_diag_text)
    found_intents: set[str] = set()
    for name, pattern in _INTENT_PATTERNS:
        if name in {"encender", "apagar"} and "luces" in found_intents:
            continue
        if name in {"girar_derecha", "girar_izquierda"} and (
            "diagonal_derecha" in found_intents or "diagonal_izquierda" in found_intents
        ):
            continue
        if name == "avanzar" and (
            "diagonal_derecha" in found_intents or "diagonal_izquierda" in found_intents
        ):
            continue
        if pattern.search(non_light_text):
            found_intents.add(name)

    # Evitar falso positivo cuando "girar derecha" coincide tanto con girar_derecha como girar_izquierda por la palabra "gira"
    if "girar_derecha" in found_intents and "girar_izquierda" in found_intents:
        has_right = bool(re.search(r"\bderech", non_light_text))
        has_left = bool(re.search(r"\bizquierd", non_light_text))
        if has_right and not has_left:
            found_intents.discard("girar_izquierda")
        elif has_left and not has_right:
            found_intents.discard("girar_derecha")

    return len(found_intents) >= 2


def _reject(
    *,
    transcripcion: str,
    motivo: str,
    proveedor: str,
    latencia_ms: int,
) -> VoiceInterpretResponse:
    return VoiceInterpretResponse(
        valido=False,
        transcripcion=transcripcion,
        codigo=None,
        duracion_ms=0,
        motivo_rechazo=motivo,
        proveedor=proveedor,
        latencia_ms=max(0, int(latencia_ms)),
        nombre_comando=None,
    )


def validate_ai_proposal(
    raw_payload: Any,
    *,
    catalog: tuple[CatalogCommand, ...] | list[CatalogCommand] = DEFAULT_GRUA_12F_CATALOG,
    proveedor: str,
    latencia_ms: int,
) -> VoiceInterpretResponse:
    """
    Valida estrictamente cualquier JSON sintético o real devuelto por un proveedor IA.
    Nunca confía ciegamente en la respuesta del modelo: verifica tipos, catálogo real,
    rango 500–1000 ms, negaciones, ambigüedad, órdenes múltiples e intentos de inyección.
    """
    safe_latency = max(0, int(latencia_ms)) if isinstance(latencia_ms, (int, float)) else 0

    if not isinstance(raw_payload, dict):
        return _reject(
            transcripcion="",
            motivo="La respuesta de IA no es un objeto JSON válido.",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    raw_valido = raw_payload.get("valido")
    if not isinstance(raw_valido, bool):
        return _reject(
            transcripcion=str(raw_payload.get("transcripcion", ""))[:200],
            motivo="Tipo inválido en campo 'valido' (se requiere booleano estricto).",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    raw_transcripcion = raw_payload.get("transcripcion")
    if not isinstance(raw_transcripcion, str):
        return _reject(
            transcripcion="",
            motivo="Tipo inválido en campo 'transcripcion' (se requiere cadena de texto).",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    transcripcion = raw_transcripcion.strip()
    if len(transcripcion) > 300:
        transcripcion = transcripcion[:300]

    # Comprobar inyección incluso si la IA rechazó o aceptó
    if _INJECTION_RE.search(transcripcion):
        return _reject(
            transcripcion=transcripcion,
            motivo="Instrucción bloqueada por patrón potencial de inyección o ruta no permitida.",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    if not raw_valido:
        raw_motivo = raw_payload.get("motivo_rechazo")
        motivo = (
            raw_motivo.strip()
            if isinstance(raw_motivo, str) and raw_motivo.strip()
            else "Instrucción rechazada por no corresponder a un comando único del catálogo."
        )
        return _reject(
            transcripcion=transcripcion,
            motivo=motivo,
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    # Si el modelo afirmó valido=True, aplicamos validación independiente exhaustiva:
    if not transcripcion:
        return _reject(
            transcripcion="",
            motivo="Transcripción vacía o silencio detectado; no se permite emitir comando.",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    normalized = _normalize_spanish_text(transcripcion)

    if _NEGATION_RE.search(normalized):
        return _reject(
            transcripcion=transcripcion,
            motivo="Instrucción rechazada por contener negación explícita.",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    if _AMBIGUOUS_RE.search(normalized):
        return _reject(
            transcripcion=transcripcion,
            motivo="Instrucción ambigua o imprecisa; especifica una acción exacta del catálogo.",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    if _is_multi_command(normalized):
        return _reject(
            transcripcion=transcripcion,
            motivo="Se detectaron múltiples órdenes en una sola frase; indica una sola acción a la vez.",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    # Validación estricta del campo codigo contra el catálogo real activo
    raw_codigo = raw_payload.get("codigo")
    if isinstance(raw_codigo, bool) or not isinstance(raw_codigo, int):
        return _reject(
            transcripcion=transcripcion,
            motivo="Tipo inválido en campo 'codigo' (se requiere entero real del catálogo).",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    catalog_by_code: dict[int, CatalogCommand] = {cmd.codigo_fisico: cmd for cmd in catalog}
    matched_cmd = catalog_by_code.get(raw_codigo)
    if matched_cmd is None:
        return _reject(
            transcripcion=transcripcion,
            motivo=f"Código '{raw_codigo}' no existe en el catálogo activo permitido.",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    # Validación estricta del campo duracion_ms: entero estricto en [500, 1000]
    raw_duracion = raw_payload.get("duracion_ms")
    if isinstance(raw_duracion, bool) or not isinstance(raw_duracion, int):
        return _reject(
            transcripcion=transcripcion,
            motivo="Tipo inválido en campo 'duracion_ms' (se requiere entero en milisegundos).",
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    if raw_duracion < MIN_DURACION_MS or raw_duracion > MAX_DURACION_MS:
        return _reject(
            transcripcion=transcripcion,
            motivo=(
                f"Duración '{raw_duracion} ms' fuera del rango seguro "
                f"({MIN_DURACION_MS}–{MAX_DURACION_MS} ms)."
            ),
            proveedor=proveedor,
            latencia_ms=safe_latency,
        )

    return VoiceInterpretResponse(
        valido=True,
        transcripcion=transcripcion,
        codigo=matched_cmd.codigo_fisico,
        duracion_ms=raw_duracion,
        motivo_rechazo=None,
        proveedor=proveedor,
        latencia_ms=safe_latency,
        nombre_comando=matched_cmd.nombre,
    )
