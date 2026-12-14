# routers/disenos.py
import os
import urllib.parse

import requests
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field

from database import get_db_connection
from services.cotizador import calcular_precio_y_tiempo
from services.seguridad import requiere_rol, usuario_actual

# rembg es pesado (modelo de IA de ~170 MB): va en requirements-ar.txt y no se instala en Render gratis.
try:
    from rembg import remove
except ImportError:
    remove = None

router = APIRouter(
    prefix="/disenos",
    tags=["Módulo de Diseños IA"],
    dependencies=[Depends(usuario_actual)],
)

API_URL_PUBLICA = os.getenv("API_URL_PUBLICA", "http://localhost:8000").rstrip("/")


class PeticionIA(BaseModel):
    prompt: str = Field(min_length=3, max_length=500)


class PeticionMedidas(BaseModel):
    ancho_cm: float = Field(gt=0, le=200)
    alto_cm: float = Field(gt=0, le=200)
    complejidad: str  # 'Bajo', 'Medio' o 'Alto'


class PeticionCotizacion(BaseModel):
    """Forma anterior (POST /disenos/cotizar): el id del diseño venía en el cuerpo."""
    diseno_id: str
    ancho_cm: float = Field(gt=0, le=200)
    alto_cm: float = Field(gt=0, le=200)
    complejidad: str  # 'Bajo', 'Medio' o 'Alto'


def _diseno_visible(cursor, diseno_id: str, usuario: dict) -> dict:
    """El diseño, si la sesión puede verlo: su cliente, el tatuador de una cita que lo usa o el administrador."""
    cursor.execute(
        """
        SELECT d.id, d.cliente_id, d.prompt_utilizado, d.s3_url_imagen, d.fecha_generacion,
               EXISTS (SELECT 1 FROM citas c WHERE c.diseno_id = d.id AND c.tatuador_id::text = %s) AS es_de_su_cita
        FROM disenos_ia d WHERE d.id::text = %s;
        """,
        (usuario["id"], diseno_id),
    )
    diseno = cursor.fetchone()
    puede = diseno and (
        usuario["rol"] == "admin" or str(diseno["cliente_id"]) == usuario["id"] or diseno["es_de_su_cita"]
    )
    if not puede:
        raise HTTPException(status_code=404, detail="El ID del diseño no existe.")
    return diseno


def worker_ia_pollinations(diseno_id: str, prompt_cliente: str):
    """Genera la imagen con Pollinations.ai en segundo plano y la guarda en la carpeta 'static'."""
    prompt_optimizado = f"Tattoo flash sheet art of {prompt_cliente}, white background, fine line style, digital vector art, high resolution"
    url_ia = f"https://image.pollinations.ai/prompt/{urllib.parse.quote(prompt_optimizado)}?width=512&height=512&enhance=true"

    try:
        respuesta = requests.get(url_ia, timeout=30)
        if respuesta.status_code != 200:
            print(f"[IA ERROR] El servidor de la IA respondió con código: {respuesta.status_code}")
            return

        with open(f"static/{diseno_id}.png", "wb") as archivo:
            archivo.write(respuesta.content)

        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE disenos_ia SET s3_url_imagen = %s WHERE id = %s;",
            (f"{API_URL_PUBLICA}/static/{diseno_id}.png", diseno_id),
        )
        conn.commit()
        cursor.close()
        conn.close()
    except Exception as e:
        print(f"[IA ERROR] Falló la descarga de la imagen: {e}")


@router.post("", status_code=201)
@router.post("/generar", include_in_schema=False)  # ruta anterior
def generar_diseno(pedido: PeticionIA, background_tasks: BackgroundTasks, cliente: dict = Depends(requiere_rol("cliente"))):
    """Crea el diseño de inmediato y la imagen se genera en segundo plano (consultar con GET /disenos/{id})."""
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "INSERT INTO disenos_ia (cliente_id, prompt_utilizado, s3_url_imagen) VALUES (%s, %s, 'procesando...') RETURNING id;",
            (cliente["id"], pedido.prompt),
        )
        nuevo_id = cursor.fetchone()["id"]
        conn.commit()
    finally:
        cursor.close()
        conn.close()

    background_tasks.add_task(worker_ia_pollinations, str(nuevo_id), pedido.prompt)
    return {
        "status": "success",
        "mensaje": "Diseño encolado con éxito usando Pollinations Engine.",
        "diseno_id": nuevo_id,
        "s3_url_imagen": "procesando...",
    }


@router.post("/{diseno_id}/cotizaciones")
def cotizar_diseno(diseno_id: str, medidas: PeticionMedidas, usuario: dict = Depends(usuario_actual)):
    """Estimación de precio y horas para tatuar el diseño con esas medidas (no se guarda)."""
    return calcular_cotizacion(PeticionCotizacion(diseno_id=diseno_id, **medidas.model_dump()), usuario)


@router.post("/cotizar", include_in_schema=False)  # ruta anterior: POST /disenos/{id}/cotizaciones
def calcular_cotizacion(datos: PeticionCotizacion, usuario: dict = Depends(usuario_actual)):
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        _diseno_visible(cursor, datos.diseno_id, usuario)
    finally:
        cursor.close()
        conn.close()

    calculo = calcular_precio_y_tiempo(datos.ancho_cm, datos.alto_cm, datos.complejidad)
    return {
        "status": "success",
        "algoritmo": "Modelo de Estimación Paramétrica InkBrain v1.0",
        "datos_analizados": {
            "diseno_id": datos.diseno_id,
            "dimensiones": f"{datos.ancho_cm}x{datos.alto_cm} cm",
            "area_total_cm2": calculo["area_total_cm2"],
            "nivel_complejidad": calculo["nivel_complejidad"],
            "multiplicador_complejidad": calculo["multiplicador_complejidad"],
        },
        "resultado_cotizacion": {
            "precio_base_insumos": calculo["precio_base_insumos"],
            "precio_sugerido_final": calculo["precio_sugerido_final"],
            "moneda": "MXN",
            "horas_estimadas_sesion": calculo["horas_estimadas_sesion"],
            "mensaje_advertencia": "Este precio es una estimación automatizada para el estudio. Sujeto a cambios menores por el artista.",
        },
    }


@router.get("/{diseno_id}")
def consultar_diseno(diseno_id: str, usuario: dict = Depends(usuario_actual)):
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        diseno = _diseno_visible(cursor, diseno_id, usuario)
    finally:
        cursor.close()
        conn.close()
    datos = {k: diseno[k] for k in ("id", "prompt_utilizado", "s3_url_imagen", "fecha_generacion")}
    return {"status": "success", "data": datos}


@router.put("/{diseno_id}/imagen-ar")
@router.post("/{diseno_id}/preparar-ar", include_in_schema=False)  # ruta anterior
def preparar_imagen_ar(diseno_id: str, usuario: dict = Depends(usuario_actual)):
    """Crea (o vuelve a crear) la versión sin fondo para realidad aumentada. Es idempotente: PUT."""
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        diseno = _diseno_visible(cursor, diseno_id, usuario)
    finally:
        cursor.close()
        conn.close()

    if remove is None:
        raise HTTPException(status_code=503, detail="La preparación para AR no está disponible en este servidor.")

    ruta_original = f"static/{diseno['id']}.png"
    ruta_ar = f"static/{diseno['id']}_ar.png"
    if not os.path.exists(ruta_original):
        raise HTTPException(status_code=404, detail="La imagen original no existe. Verifique el ID.")

    try:
        with open(ruta_original, "rb") as archivo_entrada:
            salida = remove(archivo_entrada.read())
        with open(ruta_ar, "wb") as archivo_salida:
            archivo_salida.write(salida)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error procesando la imagen para AR: {e}")

    return {
        "status": "success",
        "mensaje": "Fondo eliminado exitosamente. Imagen lista para motor AR.",
        "diseno_id": diseno_id,
        "url_ar_transparente": f"{API_URL_PUBLICA}/static/{diseno['id']}_ar.png",
    }
