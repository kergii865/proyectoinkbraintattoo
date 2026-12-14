import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Col, FloatingLabel, Form, Modal, Row, Spinner } from 'react-bootstrap';
import { ArrowRightLeft, MailPlus, Pencil, RotateCcw, Trash2, UserMinus, UserPlus, UsersRound } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatMXN } from '../lib/format';
import { leerTarifa, pareceCorreo } from '../lib/validacion';
import { TARIFA_BASE_POR_DEFECTO } from '../lib/cotizacion';
import { Avatar, EmptyState, PageHeader } from '../components/ui';
import EditarTatuadorModal from '../components/EditarTatuadorModal';
import ReasignarCitasModal from '../components/ReasignarCitasModal';

const FORM_VACIO = { nombre: '', email: '', especialidad: '', tarifa_base: '' };

const ESTADOS = {
  activo: { texto: 'Activo', bg: 'success-subtle', color: 'success-emphasis' },
  invitacion: { texto: 'Invitación enviada', bg: 'warning-subtle', color: 'warning-emphasis' },
  sin_confirmar: { texto: 'Sin confirmar correo', bg: 'secondary-subtle', color: 'body-secondary' },
  baja: { texto: 'De baja', bg: 'danger-subtle', color: 'danger-emphasis' },
};

// Activos primero (los de baja al final) y por nombre, igual que la API.
const ordenar = (lista) => [...lista].sort((a, b) =>
  (a.estado === 'baja') - (b.estado === 'baja') || a.nombre.localeCompare(b.nombre, 'es'));

const reemplazar = (lista, tatuador) =>
  ordenar([...lista.filter((t) => t.id !== tatuador.id), tatuador]);

// Vista del administrador: alta, edición, baja y reactivación de tatuadores; reasignación de las citas
// de los dados de baja y eliminación definitiva (solo de los dados de baja sin citas pendientes).
export default function VistaAdminTatuadores({ onNotify, onSesionVencida }) {
  const [tatuadores, setTatuadores] = useState(null); // null = cargando
  const [errorCarga, setErrorCarga] = useState(null);
  const [form, setForm] = useState(FORM_VACIO);
  const [errorForm, setErrorForm] = useState(null);
  const [enviando, setEnviando] = useState(false);
  const [ocupado, setOcupado] = useState(null); // id del tatuador con una acción en curso
  const [porDarDeBaja, setPorDarDeBaja] = useState(null);
  const [porEditar, setPorEditar] = useState(null);
  const [porEliminar, setPorEliminar] = useState(null);
  const [porReasignar, setPorReasignar] = useState(null);

  const sesionVencida = useCallback((e) => {
    if (e.status === 401 || e.status === 403) {
      onSesionVencida('Tu sesión terminó. Vuelve a iniciar sesión.');
      return true;
    }
    return false;
  }, [onSesionVencida]);

  const cargar = useCallback(() => apiFetch('/admin/tatuadores'), []);

  useEffect(() => {
    let vigente = true;
    cargar()
      .then((r) => { if (vigente) setTatuadores(r.tatuadores); })
      .catch((e) => { if (vigente && !sesionVencida(e)) setErrorCarga(e.message); });
    return () => { vigente = false; };
  }, [cargar, sesionVencida]);

  // Tras reasignar, los contadores de citas pendientes cambian en dos tatuadores: se recarga la lista.
  const citaReasignada = (mensaje) => {
    onNotify(mensaje);
    cargar().then((r) => setTatuadores(r.tatuadores)).catch(() => {});
  };

  const set = (campo) => (e) => setForm({ ...form, [campo]: e.target.value });

  const darDeAlta = async (e) => {
    e.preventDefault();
    setErrorForm(null);
    if (form.nombre.trim().length < 2) {
      setErrorForm('Escribe el nombre del tatuador.');
      return;
    }
    if (!pareceCorreo(form.email)) {
      setErrorForm('Escribe un correo válido, por ejemplo nombre@gmail.com.');
      return;
    }
    const tarifa = leerTarifa(form.tarifa_base);
    if (Number.isNaN(tarifa)) {
      setErrorForm('La tarifa base debe ser un número mayor o igual a 0.');
      return;
    }
    setEnviando(true);
    try {
      const r = await apiFetch('/admin/tatuadores', {
        method: 'POST',
        body: { nombre: form.nombre, email: form.email, especialidad: form.especialidad || null, tarifa_base: tarifa },
      });
      setTatuadores((lista) => reemplazar(lista || [], r.tatuador));
      setForm(FORM_VACIO);
      onNotify(r.mensaje);
    } catch (err) {
      if (!sesionVencida(err)) setErrorForm(err.message);
    } finally {
      setEnviando(false);
    }
  };

  // Acciones sobre un tatuador de la lista. Devuelven true, o el mensaje de error de la API
  // (que se muestra como aviso salvo que lo muestre quien llamó, como el modal de edición).
  const accion = async (tatuador, ruta, method, body, avisarError = true) => {
    setOcupado(tatuador.id);
    try {
      const r = await apiFetch(`/admin/tatuadores/${tatuador.id}${ruta ? `/${ruta}` : ''}`, { method, body });
      if (method === 'DELETE') setTatuadores((lista) => lista.filter((t) => t.id !== tatuador.id));
      else if (r.tatuador) setTatuadores((lista) => reemplazar(lista, r.tatuador));
      onNotify(r.mensaje);
      return true;
    } catch (err) {
      if (!sesionVencida(err) && avisarError) onNotify(err.message);
      return err.message;
    } finally {
      setOcupado(null);
    }
  };

  const confirmarBaja = () => {
    accion(porDarDeBaja, '', 'PATCH', { activo: false });
    setPorDarDeBaja(null);
  };

  const confirmarEliminacion = () => {
    accion(porEliminar, '', 'DELETE');
    setPorEliminar(null);
  };

  const guardarEdicion = (tatuador, datos) => accion(tatuador, '', 'PUT', datos, false);

  const activos = tatuadores?.filter((t) => t.estado === 'activo').length ?? 0;

  return (
    <>
      <PageHeader
        title="Tatuadores"
        subtitle="Solo los tatuadores que des de alta pueden entrar al espacio del tatuador."
      />

      <Row className="g-4">
        <Col lg={5}>
          <Card>
            <Card.Body className="p-4">
              <h2 className="t-title-3 mb-1">Dar de alta</h2>
              <p className="t-subhead text-label-2 mb-4">
                Si ya tiene cuenta, entra con su misma contraseña. Si no, le enviamos una invitación por correo para que elija una.
              </p>
              {errorForm && <Alert variant="danger" className="t-subhead">{errorForm}</Alert>}
              <Form onSubmit={darDeAlta} className="d-grid gap-3" noValidate>
                <FloatingLabel controlId="alta-nombre" label="Nombre completo">
                  <Form.Control required minLength={2} autoComplete="off" placeholder="Nombre completo" value={form.nombre} onChange={set('nombre')} />
                </FloatingLabel>
                <FloatingLabel controlId="alta-email" label="Correo electrónico">
                  <Form.Control type="email" required autoComplete="off" inputMode="email" placeholder="Correo electrónico" value={form.email} onChange={set('email')} />
                </FloatingLabel>
                <FloatingLabel controlId="alta-especialidad" label="Especialidad (opcional)">
                  <Form.Control maxLength={120} autoComplete="off" placeholder="Especialidad" value={form.especialidad} onChange={set('especialidad')} />
                </FloatingLabel>
                <div>
                  <FloatingLabel controlId="alta-tarifa" label="Tarifa base en MXN (opcional)">
                    <Form.Control
                      type="number"
                      min={0}
                      step={50}
                      inputMode="numeric"
                      placeholder="Tarifa base"
                      value={form.tarifa_base}
                      onChange={set('tarifa_base')}
                      aria-describedby="alta-tarifa-ayuda"
                    />
                  </FloatingLabel>
                  <Form.Text id="alta-tarifa-ayuda" className="t-footnote">
                    Se suma a la cotización del cliente. Si la dejas vacía se usan {formatMXN(TARIFA_BASE_POR_DEFECTO)}.
                  </Form.Text>
                </div>
                <Button type="submit" variant="primary" size="lg" className="d-inline-flex align-items-center justify-content-center gap-2" disabled={enviando}>
                  {enviando
                    ? <Spinner animation="border" size="sm" aria-hidden="true" />
                    : <UserPlus size={20} aria-hidden="true" />}
                  Dar de alta
                </Button>
              </Form>
            </Card.Body>
          </Card>
        </Col>

        <Col lg={7}>
          <section aria-labelledby="lista-tatuadores">
            <div className="d-flex align-items-baseline justify-content-between mb-3">
              <h2 id="lista-tatuadores" className="t-title-3 mb-0">Equipo</h2>
              {tatuadores && <span className="t-subhead text-label-2">{activos} {activos === 1 ? 'activo' : 'activos'}</span>}
            </div>

            {errorCarga && <Alert variant="danger" className="t-subhead">{errorCarga}</Alert>}

            {!tatuadores && !errorCarga && (
              <div className="text-center py-5" role="status">
                <Spinner animation="border" aria-hidden="true" />
                <span className="visually-hidden">Cargando tatuadores…</span>
              </div>
            )}

            {tatuadores?.length === 0 && (
              <EmptyState icon={<UsersRound size={28} aria-hidden="true" />} title="Aún no hay tatuadores">
                Da de alta al primero con el formulario.
              </EmptyState>
            )}

            {tatuadores?.length > 0 && (
              <ul className="list-unstyled d-grid gap-3 mb-0">
                {tatuadores.map((t) => {
                  const estado = ESTADOS[t.estado] || ESTADOS.activo;
                  const enCurso = ocupado === t.id;
                  return (
                    <li key={t.id}>
                      <Card className={t.estado === 'baja' ? 'opacity-75' : undefined}>
                        <Card.Body className="d-flex flex-column flex-sm-row gap-3 align-items-sm-center">
                          <div className="d-flex gap-3 align-items-center flex-grow-1 min-w-0">
                            <Avatar nombre={t.nombre} size={44} />
                            <div className="min-w-0">
                              <div className="d-flex flex-wrap align-items-center gap-2">
                                <h3 className="t-headline mb-0 text-truncate">{t.nombre}</h3>
                                <span className={`badge rounded-pill status-badge bg-${estado.bg} text-${estado.color}`}>{estado.texto}</span>
                              </div>
                              {t.estado === 'baja' && t.citas_pendientes > 0 && (
                                <div className="t-footnote text-warning-emphasis fw-semibold">
                                  {t.citas_pendientes === 1 ? '1 cita por reasignar' : `${t.citas_pendientes} citas por reasignar`}
                                </div>
                              )}
                              <div className="t-footnote text-label-2 text-truncate">
                                {t.email}{t.especialidad ? ` · ${t.especialidad}` : ''}
                                {t.tarifa_base != null ? ` · Tarifa ${formatMXN(t.tarifa_base, { conMoneda: false })}` : ''}
                              </div>
                            </div>
                          </div>

                          <div className="d-flex flex-wrap gap-2 flex-shrink-0">
                            <Button variant="tinted" size="sm" className="d-inline-flex align-items-center gap-1" disabled={enCurso} onClick={() => setPorEditar(t)}>
                              <Pencil size={16} aria-hidden="true" /> Editar
                            </Button>
                            {t.estado === 'invitacion' && (
                              <Button variant="tinted" size="sm" className="d-inline-flex align-items-center gap-1" disabled={enCurso} onClick={() => accion(t, 'invitaciones', 'POST')}>
                                <MailPlus size={16} aria-hidden="true" /> Reenviar invitación
                              </Button>
                            )}
                            {t.estado === 'baja' ? (
                              <>
                                <Button variant="tinted-success" size="sm" className="d-inline-flex align-items-center gap-1" disabled={enCurso} onClick={() => accion(t, '', 'PATCH', { activo: true })}>
                                  <RotateCcw size={16} aria-hidden="true" /> Reactivar
                                </Button>
                                {t.citas_pendientes > 0 ? (
                                  <Button variant="primary" size="sm" className="d-inline-flex align-items-center gap-1" disabled={enCurso} onClick={() => setPorReasignar(t)}>
                                    <ArrowRightLeft size={16} aria-hidden="true" /> Reasignar citas
                                  </Button>
                                ) : (
                                  <Button variant="tinted-danger" size="sm" className="d-inline-flex align-items-center gap-1" disabled={enCurso} onClick={() => setPorEliminar(t)}>
                                    <Trash2 size={16} aria-hidden="true" /> Eliminar
                                  </Button>
                                )}
                              </>
                            ) : (
                              <Button variant="tinted-danger" size="sm" className="d-inline-flex align-items-center gap-1" disabled={enCurso} onClick={() => setPorDarDeBaja(t)}>
                                <UserMinus size={16} aria-hidden="true" /> Dar de baja
                              </Button>
                            )}
                          </div>
                        </Card.Body>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </Col>
      </Row>

      <Modal show={Boolean(porDarDeBaja)} onHide={() => setPorDarDeBaja(null)} centered aria-labelledby="baja-titulo">
        <Modal.Header closeButton>
          <Modal.Title id="baja-titulo" className="t-title-3">¿Dar de baja a {porDarDeBaja?.nombre}?</Modal.Title>
        </Modal.Header>
        <Modal.Body className="t-subhead">
          Ya no podrá entrar ni recibir citas nuevas. Su historial se conserva y puedes reactivarlo cuando quieras.
          {porDarDeBaja?.citas_pendientes > 0 && (
            <> Tiene <strong>{porDarDeBaja.citas_pendientes} {porDarDeBaja.citas_pendientes === 1 ? 'cita pendiente' : 'citas pendientes'}</strong>: después podrás reasignarlas a otro tatuador.</>
          )}
        </Modal.Body>
        <Modal.Footer>
          <Button variant="fill" onClick={() => setPorDarDeBaja(null)}>Cancelar</Button>
          <Button variant="danger" onClick={confirmarBaja}>Dar de baja</Button>
        </Modal.Footer>
      </Modal>

      <Modal show={Boolean(porEliminar)} onHide={() => setPorEliminar(null)} centered aria-labelledby="eliminar-titulo">
        <Modal.Header closeButton>
          <Modal.Title id="eliminar-titulo" className="t-title-3">¿Eliminar a {porEliminar?.nombre} definitivamente?</Modal.Title>
        </Modal.Header>
        <Modal.Body className="t-subhead d-grid gap-2">
          <p className="mb-0">Se borra su cuenta y su perfil. <strong>Esto no se puede deshacer.</strong></p>
          <p className="mb-0 text-label-2">
            Las citas que atendió se conservan en el historial de sus clientes como «Tatuador eliminado».
            Si más adelante vuelve al estudio, tendrás que darlo de alta otra vez.
          </p>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="fill" onClick={() => setPorEliminar(null)}>Cancelar</Button>
          <Button variant="danger" onClick={confirmarEliminacion}>Eliminar definitivamente</Button>
        </Modal.Footer>
      </Modal>

      {porReasignar && (
        <ReasignarCitasModal
          key={porReasignar.id}
          tatuador={porReasignar}
          disponibles={(tatuadores || []).filter((t) => t.estado === 'activo' && t.id !== porReasignar.id)}
          onHide={() => setPorReasignar(null)}
          onReasignada={citaReasignada}
        />
      )}

      {porEditar && (
        <EditarTatuadorModal key={porEditar.id} tatuador={porEditar} onHide={() => setPorEditar(null)} onSave={guardarEdicion} />
      )}
    </>
  );
}
