# routers/perfiles_tatuadores.py
from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from database import get_db_connection
from services.cotizador import TARIFA_BASE_POR_DEFECTO
from services.seguridad import requiere_rol, usuario_actual

router = APIRouter(
    prefix="/tatuadores",
    tags=["Módulo de Perfiles de Tatuadores"],
    dependencies=[Depends(usuario_actual)],
)


class PeticionPerfilTatuador(BaseModel):
    especialidad: str | None = Field(default=None, max_length=120)
    bio: str | None = Field(default=None, max_length=1000)


@router.put("/yo/perfil")
@router.post("/crear-o-actualizar", include_in_schema=False)  # ruta anterior
def crear_o_actualizar_perfil(perfil: PeticionPerfilTatuador, tatuador: dict = Depends(requiere_rol("tatuador"))):
    """
    El tatuador de la sesión reemplaza su especialidad y su bio (PUT: lo que no se envíe queda vacío;
    repetir la petición deja el mismo resultado). La tarifa base la define el
    administrador (PATCH /admin/tatuadores/{id}).
    """
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            """
            INSERT INTO perfiles_tatuadores (usuario_id, especialidad, bio)
            VALUES (%s, %s, %s)
            ON CONFLICT (usuario_id) DO UPDATE
                SET especialidad = EXCLUDED.especialidad, bio = EXCLUDED.bio
            RETURNING id;
            """,
            (tatuador["id"], perfil.especialidad, perfil.bio),
        )
        perfil_id = cursor.fetchone()["id"]
        conn.commit()
    finally:
        cursor.close()
        conn.close()
    return {"status": "success", "mensaje": "Perfil de tatuador guardado correctamente.", "perfil_id": perfil_id}


@router.get("")
@router.get("/", include_in_schema=False)  # ruta anterior
def listar_tatuadores():
    """
    Tatuadores que el cliente puede elegir: los que dio de alta el administrador, ya activaron su
    cuenta y no están dados de baja. No incluye correos.
    """
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            """
            SELECT u.id, u.nombre, p.especialidad, COALESCE(p.tarifa_base, %s) AS tarifa_base, p.bio
            FROM usuarios u
            LEFT JOIN perfiles_tatuadores p ON p.usuario_id = u.id
            WHERE u.rol = 'tatuador' AND u.activo AND u.email_verificado
            ORDER BY LOWER(u.nombre);
            """,
            (TARIFA_BASE_POR_DEFECTO,),
        )
        tatuadores = [{**t, "id": str(t["id"]), "tarifa_base": float(t["tarifa_base"])} for t in cursor.fetchall()]
    finally:
        cursor.close()
        conn.close()
    return {"status": "success", "total": len(tatuadores), "tatuadores": tatuadores}
