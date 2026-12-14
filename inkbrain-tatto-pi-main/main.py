import os
import re
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from routers import admin, citas, disenos, gamificacion_puntos, google, pagos, perfiles_tatuadores, usuarios
from services.esquema import aplicar_migraciones
from services.firmas import jwks, verificar_comprobante
from services.seguridad import usuario_actual


@asynccontextmanager
async def al_iniciar(app):
    jwks()  # sin CLAVE_FIRMA la API no arranca
    aplicar_migraciones()
    try:
        cifradas = citas.cifrar_citas_existentes()
        if cifradas:
            print(f"Se cifraron los datos de {cifradas} citas guardadas antes del cifrado.", flush=True)
    except Exception as e:
        print(f"AVISO: no se cifraron las citas existentes ({e}).", flush=True)
    yield


# La documentación interactiva (/docs) describe todas las rutas: solo se publica si se pide
# con MOSTRAR_DOCUMENTACION=1 (útil en desarrollo; en Render se deja apagada).
MOSTRAR_DOCUMENTACION = os.getenv("MOSTRAR_DOCUMENTACION", "0") == "1"

app = FastAPI(
    title="InkBrain Tattoo API",
    description="Monolito Modular con Integración Real de Inteligencia Artificial",
    version="3.0.0",
    lifespan=al_iniciar,
    docs_url="/docs" if MOSTRAR_DOCUMENTACION else None,
    redoc_url="/redoc" if MOSTRAR_DOCUMENTACION else None,
    openapi_url="/openapi.json" if MOSTRAR_DOCUMENTACION else None,
)

# Orígenes del frontend permitidos (separados por coma). En Render: la URL pública del frontend.
ORIGENES = [o.strip().rstrip("/") for o in os.getenv("FRONTEND_URL", "http://localhost:5173").split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=ORIGENES,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)

# La API solo responde JSON e imágenes: no ejecuta scripts, no se incrusta en marcos y sus
# respuestas (datos personales) no se guardan en caché.
ENCABEZADOS_SEGURIDAD = {
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-XSS-Protection": "1; mode=block",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cache-Control": "no-store",
}


@app.middleware("http")
async def encabezados_seguridad(request: Request, call_next):
    respuesta = await call_next(request)
    for nombre, valor in ENCABEZADOS_SEGURIDAD.items():
        respuesta.headers.setdefault(nombre, valor)
    return respuesta


os.makedirs("static", exist_ok=True)

app.include_router(usuarios.router)
app.include_router(google.router)
app.include_router(admin.router)
app.include_router(citas.router)
app.include_router(citas.router_tatuadores)
app.include_router(disenos.router)
app.include_router(pagos.router)
app.include_router(pagos.router_citas)
app.include_router(perfiles_tatuadores.router)
app.include_router(gamificacion_puntos.router)
app.include_router(gamificacion_puntos.router_usuarios)

ARCHIVO_STATIC = re.compile(r"^[0-9a-f-]{36}(_ar)?\.png$")


@app.get("/static/{archivo}", dependencies=[Depends(usuario_actual)])
def imagen_static(archivo: str):
    """Imágenes generadas por el módulo de diseños. Solo con sesión y solo nombres válidos (sin rutas)."""
    ruta = os.path.join("static", archivo)
    if not ARCHIVO_STATIC.match(archivo) or not os.path.isfile(ruta):
        raise HTTPException(status_code=404, detail="La imagen no existe.")
    return FileResponse(ruta, media_type="image/png")


@app.get("/.well-known/jwks.json")
def claves_publicas():
    """Claves públicas Ed25519 para verificar los tokens de sesión y los comprobantes."""
    return jwks()


class DocumentoComprobante(BaseModel):
    comprobante: dict
    firma: str
    algoritmo: str | None = None
    kid: str | None = None


@app.post("/comprobantes/verificar")
def verificar_comprobante_de_cita(documento: DocumentoComprobante):
    """Comprueba la firma digital de un comprobante. Es pública: cualquiera puede verificar uno."""
    valido, motivo = verificar_comprobante(documento.model_dump())
    return {"valido": valido, "motivo": motivo, "comprobante": documento.comprobante if valido else None}


@app.get("/", dependencies=[Depends(usuario_actual)])
def inicio():
    return {"mensaje": "¡Bienvenido al Monolito Modular de InkBrain Tattoo con IA Real!"}
