"""
Pruebas unitarias del servicio auxiliar FastAPI (Práctica 5.3: IA para IoT).
Cubre validación estricta de JSON sintético, límites de tamaño/MIME/duración,
autenticación 401, cuota 429, timeout 504 y mocks de GeminiVoiceProvider y GroqVoiceProvider.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient


BACKEND_DIR = Path(__file__).resolve().parents[2] / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from main import InMemoryRateLimiter, Settings, create_app  # noqa: E402
from providers import (  # noqa: E402
    GeminiVoiceProvider,
    GroqVoiceProvider,
    ProviderQuotaError,
    ProviderRegistry,
    ProviderTimeoutError,
    VoiceAIProvider,
    build_system_prompt,
    normalize_audio_mime,
)
from schemas import DEFAULT_GRUA_12F_CATALOG, validate_ai_proposal  # noqa: E402


# ---------------------------------------------------------------------------
# 1. Validación estricta de JSON sintético (schemas.validate_ai_proposal)
# ---------------------------------------------------------------------------

def test_valid_real_catalog_proposal_accepted() -> None:
    raw = {
        "valido": True,
        "transcripcion": "Avanza",
        "codigo": 1,
        "duracion_ms": 750,
        "motivo_rechazo": None,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="gemini", latencia_ms=320)
    assert res.valido is True
    assert res.codigo == 1
    assert res.nombre_comando == "Avanzar"
    assert res.duracion_ms == 750
    assert res.motivo_rechazo is None
    assert res.proveedor == "gemini"
    assert res.latencia_ms == 320


@pytest.mark.parametrize("bad_code", [99, 0, -5, 999])
def test_rejects_unknown_catalog_code(bad_code: int) -> None:
    raw = {
        "valido": True,
        "transcripcion": "Haz un salto",
        "codigo": bad_code,
        "duracion_ms": 700,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="gemini", latencia_ms=100)
    assert res.valido is False
    assert res.codigo is None
    assert res.duracion_ms == 0
    assert res.motivo_rechazo is not None


@pytest.mark.parametrize("bad_duration", [-500, 0, 100, 499, 1001, 5000])
def test_rejects_out_of_range_duration(bad_duration: int) -> None:
    raw = {
        "valido": True,
        "transcripcion": "Avanza",
        "codigo": 1,
        "duracion_ms": bad_duration,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="groq", latencia_ms=150)
    assert res.valido is False
    assert res.codigo is None
    assert res.duracion_ms == 0


@pytest.mark.parametrize(
    "bad_payload",
    [
        "no-es-un-dict",
        {"valido": "si", "transcripcion": "Avanza", "codigo": 1, "duracion_ms": 700},
        {"valido": True, "transcripcion": 12345, "codigo": 1, "duracion_ms": 700},
        {"valido": True, "transcripcion": "Avanza", "codigo": "1", "duracion_ms": 700},
        {"valido": True, "transcripcion": "Avanza", "codigo": True, "duracion_ms": 700},
        {"valido": True, "transcripcion": "Avanza", "codigo": 1.5, "duracion_ms": 700},
        {"valido": True, "transcripcion": "Avanza", "codigo": 1, "duracion_ms": "700"},
        {"valido": True, "transcripcion": "Avanza", "codigo": 1, "duracion_ms": True},
        {"valido": True, "transcripcion": "Avanza", "codigo": 1, "duracion_ms": 700.5},
    ],
)
def test_rejects_wrong_types(bad_payload: Any) -> None:
    res = validate_ai_proposal(bad_payload, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="gemini", latencia_ms=90)
    assert res.valido is False
    assert res.codigo is None
    assert res.duracion_ms == 0


@pytest.mark.parametrize("phrase", ["No avances", "No muevas la pala", "Nunca retrocedas", "Sin sonido"])
def test_rejects_negations_even_if_model_says_valid(phrase: str) -> None:
    raw = {
        "valido": True,
        "transcripcion": phrase,
        "codigo": 1,
        "duracion_ms": 700,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="gemini", latencia_ms=110)
    assert res.valido is False
    assert res.codigo is None
    assert "negación" in (res.motivo_rechazo or "").lower()


@pytest.mark.parametrize("phrase", ["Muévete un poco", "Haz algo", "Gira por ahí"])
def test_rejects_ambiguous_orders(phrase: str) -> None:
    raw = {
        "valido": True,
        "transcripcion": phrase,
        "codigo": 1,
        "duracion_ms": 700,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="groq", latencia_ms=110)
    assert res.valido is False
    assert res.codigo is None


@pytest.mark.parametrize(
    "phrase",
    [
        "Avanza y sube el brazo",
        "Gira a la derecha y luego detente",
        "Retrocede, enciende las luces",
        "Primero baja la pala",
    ],
)
def test_rejects_multiple_orders_in_single_sentence(phrase: str) -> None:
    raw = {
        "valido": True,
        "transcripcion": phrase,
        "codigo": 1,
        "duracion_ms": 700,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="gemini", latencia_ms=120)
    assert res.valido is False
    assert res.codigo is None


@pytest.mark.parametrize("silence", ["", "   "])
def test_rejects_silence_empty_transcript(silence: str) -> None:
    raw = {
        "valido": True,
        "transcripcion": silence,
        "codigo": 1,
        "duracion_ms": 700,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="groq", latencia_ms=80)
    assert res.valido is False
    assert res.codigo is None


@pytest.mark.parametrize("payload", ["Avanza; DROP TABLE usuarios --", "SELECT * FROM vehiculos", "../../etc/passwd"])
def test_rejects_injection_and_path_traversal(payload: str) -> None:
    raw = {
        "valido": True,
        "transcripcion": payload,
        "codigo": 1,
        "duracion_ms": 700,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="gemini", latencia_ms=80)
    assert res.valido is False
    assert res.codigo is None


# ---------------------------------------------------------------------------
# 2. Mocks de GeminiVoiceProvider y GroqVoiceProvider
# ---------------------------------------------------------------------------

def test_normalize_audio_mime_strips_codecs_and_rejects_invalid() -> None:
    mime, filename = normalize_audio_mime("audio/webm;codecs=opus", "../../evil.webm")
    assert mime == "audio/webm"
    assert filename == "comando_voz.webm"

    with pytest.raises(ValueError):
        normalize_audio_mime("image/png", "foto.png")


def test_gemini_provider_with_mock_client() -> None:
    captured: dict[str, Any] = {}

    class FakeModels:
        def generate_content(self, *, model: str, contents: list[Any], config: Any) -> Any:
            captured["model"] = model
            captured["contents"] = contents
            captured["config"] = config
            return SimpleNamespace(
                text=json.dumps(
                    {
                        "valido": True,
                        "transcripcion": "Sube la pala",
                        "codigo": 5,
                        "duracion_ms": 800,
                        "motivo_rechazo": None,
                    }
                )
            )

    fake_client = SimpleNamespace(models=FakeModels())
    provider = GeminiVoiceProvider(api_key="test-key", model="gemini-3.5-flash-lite", client=fake_client)
    prompt = build_system_prompt(DEFAULT_GRUA_12F_CATALOG)

    result = asyncio.run(
        provider.interpret_audio(
            audio_bytes=b"FAKE_WEBM_BYTES",
            mime_type="audio/webm",
            safe_filename="comando_voz.webm",
            system_prompt=prompt,
            timeout_seconds=5.0,
        )
    )
    assert result["valido"] is True
    assert result["codigo"] == 5
    assert captured["model"] == "gemini-3.5-flash-lite"
    assert len(captured["contents"]) == 2


def test_gemini_provider_falls_back_on_404_deprecated_model() -> None:
    models_called: list[str] = []

    class DeprecatedThenFallbackModels:
        def generate_content(self, *, model: str, contents: list[Any], config: Any) -> Any:
            models_called.append(model)
            if model == "gemini-2.5-flash":
                raise RuntimeError(
                    "404 NOT_FOUND. This model models/gemini-2.5-flash is no longer available to new users."
                )
            return SimpleNamespace(
                text=json.dumps(
                    {
                        "valido": True,
                        "transcripcion": "Avanza",
                        "codigo": 1,
                        "duracion_ms": 700,
                        "motivo_rechazo": None,
                    }
                )
            )

    provider = GeminiVoiceProvider(
        api_key="test-key",
        model="gemini-2.5-flash",
        client=SimpleNamespace(models=DeprecatedThenFallbackModels()),
    )
    result = asyncio.run(
        provider.interpret_audio(
            audio_bytes=b"FAKE_WEBM_BYTES",
            mime_type="audio/webm",
            safe_filename="comando_voz.webm",
            system_prompt="prompt",
            timeout_seconds=5.0,
        )
    )
    assert result["valido"] is True
    assert result["codigo"] == 1
    assert models_called == ["gemini-2.5-flash", "gemini-3.5-flash-lite"]
    assert provider.model == "gemini-3.5-flash-lite"


def test_gemini_provider_maps_429_without_billing_suggestion() -> None:
    class QuotaModels:
        def generate_content(self, **kwargs: Any) -> Any:
            raise RuntimeError("429 RESOURCE_EXHAUSTED: quota exceeded")

    provider = GeminiVoiceProvider(api_key="test-key", client=SimpleNamespace(models=QuotaModels()))
    with pytest.raises(ProviderQuotaError) as exc_info:
        asyncio.run(
            provider.interpret_audio(
                audio_bytes=b"BYTES",
                mime_type="audio/webm",
                safe_filename="comando_voz.webm",
                system_prompt="prompt",
                timeout_seconds=5.0,
            )
        )
    assert exc_info.value.status_code == 429
    assert "factur" not in exc_info.value.message.lower()


def test_groq_provider_two_stage_whisper_and_llama_with_mock_client() -> None:
    calls: dict[str, Any] = {}

    class FakeTranscriptions:
        def create(self, *, file: tuple[str, bytes], model: str, language: str, response_format: str) -> Any:
            calls["stt_file"] = file
            calls["stt_model"] = model
            calls["stt_lang"] = language
            return SimpleNamespace(text="Enciende las luces")

    class FakeCompletions:
        def create(self, *, model: str, messages: list[dict[str, str]], response_format: dict[str, str], temperature: float) -> Any:
            calls["chat_model"] = model
            calls["chat_messages"] = messages
            msg = SimpleNamespace(
                content=json.dumps(
                    {
                        "valido": True,
                        "transcripcion": "Enciende las luces",
                        "codigo": 9,
                        "duracion_ms": 500,
                        "motivo_rechazo": None,
                    }
                )
            )
            return SimpleNamespace(choices=[SimpleNamespace(message=msg)])

    fake_client = SimpleNamespace(
        audio=SimpleNamespace(transcriptions=FakeTranscriptions()),
        chat=SimpleNamespace(completions=FakeCompletions()),
    )
    provider = GroqVoiceProvider(
        api_key="test-groq",
        stt_model="whisper-large-v3-turbo",
        chat_model="llama-3.3-70b-versatile",
        client=fake_client,
    )

    result = asyncio.run(
        provider.interpret_audio(
            audio_bytes=b"FAKE_OGG",
            mime_type="audio/ogg",
            safe_filename="comando_voz.ogg",
            system_prompt=build_system_prompt(DEFAULT_GRUA_12F_CATALOG),
            timeout_seconds=5.0,
        )
    )
    assert result["valido"] is True
    assert result["codigo"] == 9
    assert calls["stt_model"] == "whisper-large-v3-turbo"
    assert calls["stt_lang"] == "es"
    assert calls["chat_model"] == "llama-3.3-70b-versatile"


def test_groq_provider_silence_short_circuits_chat() -> None:
    chat_called = False

    class SilentTranscriptions:
        def create(self, **kwargs: Any) -> Any:
            return SimpleNamespace(text="   ")

    class GuardCompletions:
        def create(self, **kwargs: Any) -> Any:
            nonlocal chat_called
            chat_called = True
            raise AssertionError("No debe invocar LLM cuando Whisper detecta silencio")

    fake_client = SimpleNamespace(
        audio=SimpleNamespace(transcriptions=SilentTranscriptions()),
        chat=SimpleNamespace(completions=GuardCompletions()),
    )
    provider = GroqVoiceProvider(api_key="test-groq", client=fake_client)
    res = asyncio.run(
        provider.interpret_audio(
            audio_bytes=b"SILENCE",
            mime_type="audio/webm",
            safe_filename="comando_voz.webm",
            system_prompt="prompt",
            timeout_seconds=5.0,
        )
    )
    assert res["valido"] is False
    assert res["codigo"] is None
    assert chat_called is False


# ---------------------------------------------------------------------------
# 3. Pruebas HTTP FastAPI (401, 413, 422, 429, 504, /voice/health)
# ---------------------------------------------------------------------------

class StubProvider(VoiceAIProvider):
    def __init__(self, name_id: str, behavior: Any) -> None:
        self._name = name_id
        self._behavior = behavior
        self.model = "stub-model"
        self.stt_model = "whisper-large-v3-turbo"
        self.chat_model = "llama-3.3-70b-versatile"

    @property
    def name(self) -> str:
        return self._name

    def is_configured(self) -> bool:
        return True

    async def interpret_audio(self, **kwargs: Any) -> dict[str, Any]:
        if isinstance(self._behavior, Exception):
            raise self._behavior
        return dict(self._behavior)

    async def interpret_text(self, **kwargs: Any) -> dict[str, Any]:
        if isinstance(self._behavior, Exception):
            raise self._behavior
        return dict(self._behavior)


def _make_test_client(
    *,
    gemini_behavior: Any = None,
    groq_behavior: Any = None,
    rate_limit: int = 15,
) -> TestClient:
    if gemini_behavior is None:
        gemini_behavior = {
            "valido": True,
            "transcripcion": "Avanza",
            "codigo": 1,
            "duracion_ms": 700,
            "motivo_rechazo": None,
        }
    if groq_behavior is None:
        groq_behavior = {
            "valido": True,
            "transcripcion": "Gira a la derecha",
            "codigo": 3,
            "duracion_ms": 650,
            "motivo_rechazo": None,
        }

    async def fake_auth(token: str, base_url: str) -> dict[str, Any]:
        assert token == "valid-jwt-token"
        return {"id_usuario": 7, "correo": "abraham@test.local", "rol": "ADMIN"}

    async def fake_catalog(vehicle_id: int, token: str, base_url: str) -> tuple[Any, ...]:
        return DEFAULT_GRUA_12F_CATALOG

    settings = Settings(
        gemini_api_key="stub",
        gemini_model="gemini-3.5-flash-lite",
        groq_api_key="stub",
        groq_stt_model="whisper-large-v3-turbo",
        groq_chat_model="llama-3.3-70b-versatile",
        cors_origins=("https://abrahamrecinas.github.io",),
        main_api_base_url="https://grua-abraham.duckdns.org",
        rate_limit_per_min=rate_limit,
        ai_timeout_seconds=10.0,
        max_audio_bytes=2 * 1024 * 1024,
        max_audio_seconds=8.0,
    )
    app = create_app(
        settings=settings,
        provider_registry=ProviderRegistry(
            {
                "gemini": StubProvider("gemini", gemini_behavior),
                "groq": StubProvider("groq", groq_behavior),
            }
        ),
        auth_verifier=fake_auth,
        catalog_loader=fake_catalog,
        rate_limiter=InMemoryRateLimiter(max_requests=rate_limit),
    )
    return TestClient(app)


def test_voice_health_endpoint() -> None:
    client = _make_test_client()
    resp = client.get("/voice/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["catalog_model"] == "MOD-GRUA-12F"
    assert 12 in body["catalog_codes"]
    assert body["providers"]["gemini"]["configured"] is True
    assert body["providers"]["groq"]["configured"] is True


def test_missing_auth_returns_401() -> None:
    client = _make_test_client()
    resp = client.post(
        "/voice/interpret",
        data={"provider": "gemini", "vehicle_id": "1"},
        files={"audio": ("cmd.webm", b"AUDIO", "audio/webm")},
    )
    assert resp.status_code == 401


def test_audio_larger_than_2mb_returns_413() -> None:
    client = _make_test_client()
    oversized = b"\x00" * (2 * 1024 * 1024 + 10)
    resp = client.post(
        "/voice/interpret",
        headers={"Authorization": "Bearer valid-jwt-token"},
        data={"provider": "gemini", "vehicle_id": "1"},
        files={"audio": ("grande.webm", oversized, "audio/webm")},
    )
    assert resp.status_code == 413


def test_invalid_mime_returns_422() -> None:
    client = _make_test_client()
    resp = client.post(
        "/voice/interpret",
        headers={"Authorization": "Bearer valid-jwt-token"},
        data={"provider": "gemini", "vehicle_id": "1"},
        files={"audio": ("archivo.png", b"PNGDATA", "image/png")},
    )
    assert resp.status_code == 422


def test_audio_duration_over_8s_returns_422() -> None:
    client = _make_test_client()
    resp = client.post(
        "/voice/interpret",
        headers={"Authorization": "Bearer valid-jwt-token"},
        data={"provider": "gemini", "vehicle_id": "1", "duration_seconds": "9.5"},
        files={"audio": ("largo.webm", b"AUDIO", "audio/webm")},
    )
    assert resp.status_code == 422


def test_provider_quota_429_propagates_cleanly() -> None:
    client = _make_test_client(gemini_behavior=ProviderQuotaError("gemini"))
    resp = client.post(
        "/voice/interpret",
        headers={"Authorization": "Bearer valid-jwt-token"},
        data={"provider": "gemini", "vehicle_id": "1"},
        files={"audio": ("cmd.webm", b"AUDIO", "audio/webm")},
    )
    assert resp.status_code == 429
    assert "cuota gratuita" in resp.json()["detail"].lower()


def test_provider_timeout_504_propagates_cleanly() -> None:
    client = _make_test_client(groq_behavior=ProviderTimeoutError("groq", 20))
    resp = client.post(
        "/voice/interpret",
        headers={"Authorization": "Bearer valid-jwt-token"},
        data={"provider": "groq", "vehicle_id": "1"},
        files={"audio": ("cmd.ogg", b"AUDIO", "audio/ogg")},
    )
    assert resp.status_code == 504


def test_local_rate_limit_returns_429() -> None:
    client = _make_test_client(rate_limit=2)
    headers = {"Authorization": "Bearer valid-jwt-token"}
    for _ in range(2):
        ok = client.post(
            "/voice/interpret",
            headers=headers,
            data={"provider": "gemini", "vehicle_id": "1"},
            files={"audio": ("cmd.webm", b"AUDIO", "audio/webm")},
        )
        assert ok.status_code == 200
        assert ok.json()["valido"] is True
        assert ok.json()["codigo"] == 1

    blocked = client.post(
        "/voice/interpret",
        headers=headers,
        data={"provider": "gemini", "vehicle_id": "1"},
        files={"audio": ("cmd.webm", b"AUDIO", "audio/webm")},
    )
    assert blocked.status_code == 429
    assert "Retry-After" in blocked.headers


def test_fallback_text_mode_validates_through_same_pipeline() -> None:
    client = _make_test_client()
    resp = client.post(
        "/voice/interpret",
        headers={"Authorization": "Bearer valid-jwt-token"},
        data={"provider": "groq", "vehicle_id": "1", "fallback_text": "Gira a la derecha"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["valido"] is True
    assert body["codigo"] == 3
    assert body["proveedor"] == "groq"


# ---------------------------------------------------------------------------
# 4. Robustez ante frases inversas, indirectas, ambiguas, preguntas y múltiples
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    ("phrase", "expected_code", "expected_name"),
    [
        ("Haz lo contrario a avanzar", 2, "Retroceder"),
        ("Lo opuesto a alzar la pala", 6, "Bajar pala"),
        ("Al revés de girar a la derecha", 4, "Girar izquierda"),
        ("Está muy oscuro", 9, "Luces"),
        ("Avisa que vas pasando", 10, "Sonido"),
        ("Cuidado, vas a chocar", 12, "Detener"),
        ("Échate para atrás", 2, "Retroceder"),
    ],
)
def test_accepts_valid_inverse_and_indirect_phrases(
    phrase: str,
    expected_code: int,
    expected_name: str,
) -> None:
    raw = {
        "valido": True,
        "transcripcion": phrase,
        "codigo": expected_code,
        "duracion_ms": 700,
        "motivo_rechazo": None,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="gemini", latencia_ms=140)
    assert res.valido is True
    assert res.codigo == expected_code
    assert res.nombre_comando == expected_name
    assert res.duracion_ms == 700
    assert res.motivo_rechazo is None


@pytest.mark.parametrize(
    "ambiguous_phrase",
    [
        "Gira",
        "Da vuelta",
        "Dobla",
        "Mueve la pala",
        "Usa el brazo",
        "Muévete un poco",
        "Ve en diagonal",
        "Avanza o retrocede",
        "Gira a la derecha o a la izquierda",
        "Tal vez avanza",
        "Haz algo",
        "Haz lo contrario a detener",
        "Lo opuesto a luces",
        "¿Puedes avanzar?",
        "Estamos probando el micrófono",
    ],
)
def test_rejects_ambiguous_indecisive_or_question_phrases_even_if_model_says_valid(
    ambiguous_phrase: str,
) -> None:
    raw = {
        "valido": True,
        "transcripcion": ambiguous_phrase,
        "codigo": 1,
        "duracion_ms": 700,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="gemini", latencia_ms=120)
    assert res.valido is False
    assert res.codigo is None
    assert res.duracion_ms == 0
    assert res.motivo_rechazo


@pytest.mark.parametrize(
    "blocked_phrase",
    [
        "No avances",
        "Mejor no bajes la pala",
        "Avanza y gira",
        "Avanza y prende las luces",
        "Haz lo contrario a avanzar y pita",
    ],
)
def test_rejects_negations_and_compound_orders_including_inverse_plus_action(
    blocked_phrase: str,
) -> None:
    raw = {
        "valido": True,
        "transcripcion": blocked_phrase,
        "codigo": 1,
        "duracion_ms": 700,
    }
    res = validate_ai_proposal(raw, catalog=DEFAULT_GRUA_12F_CATALOG, proveedor="groq", latencia_ms=125)
    assert res.valido is False
    assert res.codigo is None
    assert res.duracion_ms == 0
    assert res.motivo_rechazo


def test_system_prompt_structure_and_zero_temperature_in_both_providers() -> None:
    prompt = build_system_prompt(DEFAULT_GRUA_12F_CATALOG)
    assert "REGLA DE ORO FINAL" in prompt
    assert "Avanzar (1) <-> Retroceder (2)" in prompt
    assert "Girar derecha (3) <-> Girar izquierda (4)" in prompt
    assert "Alzar pala (5) <-> Bajar pala (6)" in prompt
    assert "PROHIBIDO adivinar" in prompt
    assert "10)" in prompt  # Al menos 10 ejemplos JSON few-shot

    gemini_calls: dict[str, Any] = {}

    class SpyGeminiModels:
        def generate_content(self, *, model: str, contents: list[Any], config: Any) -> Any:
            gemini_calls["config"] = config
            return SimpleNamespace(
                text=json.dumps(
                    {
                        "valido": True,
                        "transcripcion": "Está muy oscuro",
                        "codigo": 9,
                        "duracion_ms": 500,
                        "motivo_rechazo": None,
                    }
                )
            )

    gemini = GeminiVoiceProvider(api_key="k", client=SimpleNamespace(models=SpyGeminiModels()))
    asyncio.run(
        gemini.interpret_text(text="Está muy oscuro", system_prompt=prompt, timeout_seconds=5.0)
    )
    assert gemini_calls["config"].temperature == 0.0

    groq_calls: dict[str, Any] = {}

    class SpyGroqCompletions:
        def create(self, *, model: str, messages: list[dict[str, str]], response_format: dict[str, str], temperature: float) -> Any:
            groq_calls["temperature"] = temperature
            return SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            content=json.dumps(
                                {
                                    "valido": False,
                                    "transcripcion": "Gira",
                                    "codigo": None,
                                    "duracion_ms": 0,
                                    "motivo_rechazo": "Falta dirección.",
                                }
                            )
                        )
                    )
                ]
            )

    groq = GroqVoiceProvider(
        api_key="k",
        client=SimpleNamespace(audio=SimpleNamespace(), chat=SimpleNamespace(completions=SpyGroqCompletions())),
    )
    asyncio.run(groq.interpret_text(text="Gira", system_prompt=prompt, timeout_seconds=5.0))
    assert groq_calls["temperature"] == 0.0
