import { useCallback, useEffect, useState } from 'react';
import { Container, Toast } from 'react-bootstrap';
import { CalendarCheck, CalendarClock, CalendarPlus, CircleCheck, FileCheck2, LayoutGrid, UsersRound, Wand2 } from 'lucide-react';

import { apiFetch, borrarSesion, guardarSesion, leerSesion } from './lib/api';
import { calcularCotizacion } from './lib/cotizacion';
import { buscarChoque, estimarDuracionHoras, opcionesDeHorario, yaPaso } from './lib/agenda';
import { formatMXN } from './lib/format';
import { huellaSHA256, imagenParaGuardar } from './lib/imagen';
import { convertImageToTattooStencil } from './lib/stencil';
import { descargarComprobante } from './lib/comprobante';
import { useColorMode } from './hooks/useColorMode';

import AppNavbar, { TabBar } from './components/AppNavbar';
import PantallaAcceso from './views/PantallaAcceso';
import VistaEstudio from './views/VistaEstudio';
import VistaAgendar from './views/VistaAgendar';
import VistaAdminTatuadores from './views/VistaAdminTatuadores';
import VistaVerificarComprobante from './views/VistaVerificarComprobante';
import SeguridadModal from './components/SeguridadModal';
import { VistaAgendaTatuador, VistaDisenosTatuador, VistaMisCitas } from './views/VistasListas';

// Primera pestaña de cada rol (a donde lleva el logo y donde se entra al iniciar sesión).
const INICIO_POR_ROL = { tatuador: 'panel-tatuador', admin: 'admin-tatuadores', cliente: 'ia-cotizador' };
const inicioDe = (rol) => INICIO_POR_ROL[rol] || INICIO_POR_ROL.cliente;

export default function App() {
  const { modo, alternar } = useColorMode();

  // Sin sesión (o sin correo confirmado) solo se muestra la pantalla de acceso.
  const [sesion, setSesion] = useState(leerSesion);
  const user = sesion?.usuario ?? null;

  const [activeTab, setActiveTab] = useState(() => inicioDe(leerSesion()?.usuario.rol));
  const [notification, setNotification] = useState(null);

  // Tatuadores que el cliente puede elegir: los que dio de alta el administrador (null = cargando)
  const [tatuadores, setTatuadores] = useState(null);

  // Citas de la sesión: las del cliente o la agenda del tatuador
  const [appointments, setAppointments] = useState([]);
  const [citasListas, setCitasListas] = useState(false);
  const [agendando, setAgendando] = useState(false);

  // Horarios ocupados del tatuador elegido en la fecha elegida (de todos sus clientes).
  // `version` sube para volver a pedirlos después de agendar, cancelar o un choque.
  const [ocupados, setOcupados] = useState({ clave: null, lista: [] });
  const [versionAgenda, setVersionAgenda] = useState(0);

  // Generador IA + cotizador
  const [aiMode, setAiMode] = useState('texto'); // 'texto' | 'imagen'
  const [promptText, setPromptText] = useState('');
  const [refNotes, setRefNotes] = useState('');
  const [uploadedFile, setUploadedFile] = useState(null);
  const [uploadedPreview, setUploadedPreview] = useState(null);
  const [generatedImage, setGeneratedImage] = useState(null);
  const [isGenerating, setIsGenerating] = useState(false);

  const [quoteParams, setQuoteParams] = useState({
    estilo: 'Blackwork',
    zona: 'Antebrazo',
    tamano: 15,
    color: 'Blanco y Negro',
    tatuador_id: '',
  });

  const [bookingForm, setBookingForm] = useState({ fecha: '', hora: '', notas: '' });

  const esTatuador = user?.rol === 'tatuador';
  const esAdmin = user?.rol === 'admin';
  // Si el tatuador elegido ya no está disponible (p. ej. lo dieron de baja), se toma el primero de la lista.
  const artistaActual = tatuadores?.find((t) => t.id === quoteParams.tatuador_id) || tatuadores?.[0] || null;
  const cotizacionActual = calcularCotizacion(quoteParams, artistaActual?.tarifaBase);
  const duracionActual = estimarDuracionHoras(quoteParams.tamano);
  const claveAgenda = artistaActual && bookingForm.fecha ? `${artistaActual.id}|${bookingForm.fecha}` : null;
  const agendaLista = ocupados.clave === claveAgenda;
  const horariosActuales = opcionesDeHorario({
    citas: agendaLista ? ocupados.lista : [],
    tatuador_id: artistaActual?.id,
    fecha: bookingForm.fecha,
    duracion_horas: duracionActual,
  }).map((h) => (claveAgenda && !agendaLista && !h.disabled ? { ...h, disabled: true, motivo: 'Cargando' } : h));

  // El tatuador ve como "diseños" los que sus clientes adjuntaron a sus citas.
  const disenosTatuador = appointments.filter((c) => c.imagen_diseno || c.descripcion);

  const tabs = esAdmin
    ? [
        { id: 'admin-tatuadores', label: 'Tatuadores', icon: UsersRound },
        { id: 'admin-comprobantes', label: 'Comprobantes', icon: FileCheck2 },
      ]
    : esTatuador
    ? [
        { id: 'panel-tatuador', label: 'Agenda', icon: CalendarClock, count: appointments.length },
        { id: 'disenos-tatuador', label: 'Diseños', icon: LayoutGrid, count: disenosTatuador.length },
      ]
    : [
        { id: 'ia-cotizador', label: 'Diseñar', icon: Wand2 },
        { id: 'agendar', label: 'Agendar', icon: CalendarPlus },
        { id: 'mis-citas', label: 'Mis citas', icon: CalendarCheck, count: appointments.length },
      ];

  // Si el rol cambió (p. ej. el administrador lo dio de alta como tatuador), la pestaña abierta
  // puede no existir para el rol nuevo: se muestra la primera de su rol.
  const tabActual = tabs.some((t) => t.id === activeTab) ? activeTab : tabs[0].id;

  const notify = (msg) => setNotification({ id: Date.now(), msg });

  const navigate = (tab) => {
    setActiveTab(tab);
    if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const iniciarSesion = useCallback((nueva, mensaje) => {
    guardarSesion(nueva);
    setSesion(nueva);
    setActiveTab(inicioDe(nueva.usuario.rol));
    setNotification({ id: Date.now(), msg: mensaje || `Hola, ${nueva.usuario.nombre}.` });
  }, []);

  // Sesión nueva sin cambiar de pestaña (p. ej. al activar la verificación en dos pasos)
  const actualizarSesion = useCallback((nueva, mensaje) => {
    guardarSesion(nueva);
    setSesion(nueva);
    if (mensaje) setNotification({ id: Date.now(), msg: mensaje });
  }, []);
  const [viendoSeguridad, setViendoSeguridad] = useState(false);

  const cerrarSesion = useCallback((mensaje) => {
    borrarSesion();
    setSesion(null);
    // Que la siguiente cuenta que entre en este navegador no vea datos de la anterior
    setAppointments([]);
    setCitasListas(false);
    setTatuadores(null);
    setOcupados({ clave: null, lista: [] });
    setActiveTab('ia-cotizador');
    setNotification({ id: Date.now(), msg: mensaje });
  }, []);

  const handleLogout = () => {
    apiFetch('/usuarios/logout', { method: 'POST' }).catch(() => {});
    cerrarSesion('Sesión cerrada');
  };

  // Comprueba con la API que la sesión guardada siga siendo válida (no vencida ni revocada).
  const sesionId = sesion?.usuario?.id ?? null;
  useEffect(() => {
    if (!sesionId) return;
    apiFetch('/usuarios/yo')
      .then((r) => setSesion((actual) => (actual?.usuario?.id === sesionId ? { ...actual, usuario: r.usuario } : actual)))
      .catch((e) => {
        if (e.codigo === 'mfa_obligatorio') cerrarSesion('Por seguridad, el administrador debe activar la verificación en dos pasos. Inicia sesión para activarla.');
        else if (e.status === 401 || e.status === 403) cerrarSesion('Tu sesión terminó. Vuelve a iniciar sesión.');
      });
  }, [sesionId, cerrarSesion]);

  const rolActual = user?.rol;

  // Tatuadores que puede elegir el cliente
  useEffect(() => {
    if (!sesionId || rolActual !== 'cliente') return;
    let vigente = true;
    apiFetch('/tatuadores')
      .then((r) => {
        if (!vigente) return;
        setTatuadores(r.tatuadores.map((t) => ({
          id: t.id,
          nombre: t.nombre,
          especialidad: t.especialidad,
          tarifaBase: Number(t.tarifa_base),
        })));
      })
      .catch(() => { if (vigente) setTatuadores([]); });
    return () => { vigente = false; };
  }, [sesionId, rolActual]);

  // Citas de la sesión (el administrador no tiene)
  useEffect(() => {
    if (!sesionId || rolActual === 'admin') return;
    let vigente = true;
    apiFetch('/citas')
      .then((r) => { if (vigente) setAppointments(r.citas); })
      .catch((e) => {
        if (!vigente) return;
        if (e.status === 401 || e.status === 403) cerrarSesion('Tu sesión terminó. Vuelve a iniciar sesión.');
        else setNotification({ id: Date.now(), msg: 'No pudimos cargar tus citas. Recarga la página para intentarlo de nuevo.' });
      })
      .finally(() => { if (vigente) setCitasListas(true); });
    return () => { vigente = false; };
  }, [sesionId, rolActual, cerrarSesion]);

  // Agenda del tatuador elegido para la fecha elegida (para tachar los horarios ocupados)
  useEffect(() => {
    if (!sesionId || rolActual !== 'cliente' || !claveAgenda) return;
    const [tatuadorId, fecha] = claveAgenda.split('|');
    let vigente = true;
    apiFetch(`/tatuadores/${tatuadorId}/agenda?fecha=${fecha}`)
      .then((r) => {
        if (!vigente) return;
        setOcupados({
          clave: claveAgenda,
          lista: r.horarios_ocupados.map((o) => ({ ...o, id: `ocupado-${o.cita_id}`, tatuador_id: tatuadorId })),
        });
      })
      // Si no se pudo leer la agenda, se deja elegir: la API rechaza el horario si está ocupado.
      .catch(() => { if (vigente) setOcupados({ clave: claveAgenda, lista: [] }); });
    return () => { vigente = false; };
  }, [sesionId, rolActual, claveAgenda, versionAgenda]);

  const reemplazarCita = (cita) => setAppointments((prev) => prev.map((c) => (c.id === cita.id ? cita : c)));

  const handleFileChange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    setUploadedFile(file);
    setUploadedPreview(URL.createObjectURL(file));
    setGeneratedImage(null); // limpia el resultado anterior para mostrar la nueva referencia
  };

  // Generar diseño: desde texto con la IA de Pollinations, o convirtiendo la imagen subida en plantilla
  // dentro del navegador.
  const handleGenerateDesign = async (e) => {
    e.preventDefault();
    if (aiMode === 'texto' && !promptText.trim()) {
      notify('Describe tu idea para generar el diseño.');
      return;
    }
    if (aiMode === 'imagen' && !uploadedFile) {
      notify('Primero elige una imagen de referencia.');
      return;
    }

    setIsGenerating(true);
    try {
      let resultUrl;
      if (aiMode === 'imagen') {
        resultUrl = await convertImageToTattooStencil(uploadedPreview, quoteParams.estilo, quoteParams.color);
      } else {
        const colorPrompt = quoteParams.color === 'Blanco y Negro'
          ? 'black and grey ink only, monochrome, white background'
          : 'vibrant tattoo colors, white background';
        const fullPrompt = `Tattoo stencil design of ${promptText}, ${quoteParams.estilo} tattoo style, clean lineart, professional tattoo flash sheet, ${colorPrompt}`;
        const seed = Math.floor(Math.random() * 1000000);
        resultUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(fullPrompt)}?width=768&height=768&seed=${seed}&nologo=true`;

        await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = resolve;
          img.onerror = reject;
          img.src = resultUrl;
        });
      }

      setGeneratedImage(resultUrl);
      notify(`Tu diseño está listo. Cotización estimada: ${formatMXN(cotizacionActual)}.`);
    } catch {
      notify('No pudimos crear el diseño. Inténtalo de nuevo.');
    } finally {
      setIsGenerating(false);
    }
  };

  // Agendar cita con el diseño y la cotización actuales. El precio y la duración definitivos
  // los calcula la API, que también rechaza el horario si otro cliente lo tomó primero.
  const handleBookAppointment = async (e) => {
    e.preventDefault();
    if (agendando) return;
    if (!artistaActual) {
      notify('Elige un tatuador disponible.');
      return;
    }
    const { fecha, hora, notas } = bookingForm;
    if (!fecha || !hora) {
      notify('Elige una fecha y un horario disponibles.');
      return;
    }
    if (yaPaso(fecha, hora)) {
      notify('Ese horario ya pasó. Elige otro.');
      return;
    }
    if (buscarChoque(ocupados.lista, { tatuador_id: artistaActual.id, fecha, hora, duracion_horas: duracionActual })) {
      setBookingForm((prev) => ({ ...prev, hora: '' }));
      notify(`${artistaActual.nombre} ya tiene una cita a esa hora. Elige otro horario.`);
      return;
    }

    setAgendando(true);
    try {
      const imagen = await imagenParaGuardar(generatedImage || uploadedPreview);
      const r = await apiFetch('/citas', {
        method: 'POST',
        body: {
          tatuador_id: artistaActual.id,
          fecha_cita: `${fecha} ${hora}`,
          estilo: quoteParams.estilo,
          zona_cuerpo: quoteParams.zona,
          tamano_cm: quoteParams.tamano,
          color: quoteParams.color,
          descripcion: (promptText || refNotes).trim() || null,
          notas_adicionales: notas.trim() || null,
          imagen_diseno: imagen,
          imagen_sha256: await huellaSHA256(imagen),
        },
      });
      setAppointments((prev) => [...prev, r.cita]);
      setBookingForm({ fecha: '', hora: '', notas: '' });
      setVersionAgenda((v) => v + 1);
      navigate('mis-citas');
      notify(r.mensaje);
    } catch (err) {
      if (err.status === 409) {
        // Otro cliente tomó el horario: se refresca la agenda para tacharlo
        setBookingForm((prev) => ({ ...prev, hora: '' }));
        setVersionAgenda((v) => v + 1);
      }
      notify(err.message);
    } finally {
      setAgendando(false);
    }
  };

  // Acciones sobre una cita existente. Devuelven true si la API aceptó el cambio.
  const accionCita = async (ruta, body, mensaje) => {
    try {
      const r = await apiFetch(ruta, { method: 'PATCH', body });
      reemplazarCita(r.cita);
      notify(mensaje(r.cita));
      return true;
    } catch (err) {
      notify(err.message);
      return false;
    }
  };

  // El tatuador confirma o rechaza (rechazar libera el horario).
  const updateAppointmentStatus = (id, nuevoEstado) =>
    accionCita(`/citas/${id}/estado`, { estado: nuevoEstado.toLowerCase() }, (c) => `Cita ${c.estado}.`);

  // El cliente cancela una de sus citas; el horario vuelve a quedar libre para otros clientes.
  const cancelAppointment = async (id) => {
    const ok = await accionCita(`/citas/${id}/estado`, { estado: 'cancelada' }, () => 'Cita cancelada. El horario quedó libre.');
    if (ok) setVersionAgenda((v) => v + 1);
    return ok;
  };

  // Comprobante de la cita firmado por la API (Ed25519), para que el cliente lo guarde.
  const comprobanteDeCita = async (cita) => {
    try {
      descargarComprobante(await apiFetch(`/citas/${cita.id}/comprobante`));
      notify('Comprobante descargado. Lleva la firma digital del estudio.');
    } catch (err) {
      notify(err.message);
    }
  };

  // El tatuador mueve una cita a otra fecha y hora libres de su agenda.
  const rescheduleAppointment = (id, { fecha, hora, motivo }) =>
    accionCita(
      `/citas/${id}/fecha`,
      { nueva_fecha: `${fecha} ${hora}`, motivo: motivo || null },
      (c) => `Cita de ${c.cliente} movida al ${c.fecha} a las ${c.hora}.`,
    );

  const toast = (
    <div className="toast-stack">
      {notification && (
        <Toast key={notification.id} onClose={() => setNotification(null)} delay={4000} autohide>
          <Toast.Body className="d-flex align-items-center gap-2">
            <CircleCheck size={20} className="text-accent flex-shrink-0" aria-hidden="true" />
            <span>{notification.msg}</span>
          </Toast.Body>
        </Toast>
      )}
    </div>
  );

  if (!user) {
    return (
      <>
        <PantallaAcceso onSesion={iniciarSesion} />
        {toast}
      </>
    );
  }

  return (
    <>
      <a href="#contenido" className="visually-hidden-focusable position-absolute top-0 start-0 m-2 btn btn-primary btn-sm" style={{ zIndex: 1100 }}>
        Saltar al contenido
      </a>

      <AppNavbar
        user={user}
        tabs={tabs}
        activeTab={tabActual}
        onNavigate={navigate}
        onHome={() => navigate(inicioDe(user.rol))}
        onLogout={handleLogout}
        onSeguridad={() => setViendoSeguridad(true)}
        colorMode={modo}
        onToggleColorMode={alternar}
      />

      <main id="contenido" className="app-main py-4 py-lg-5">
        <Container>
          {tabActual === 'ia-cotizador' && (
            <VistaEstudio
              aiMode={aiMode}
              onAiModeChange={setAiMode}
              promptText={promptText}
              onPromptChange={setPromptText}
              refNotes={refNotes}
              onRefNotesChange={setRefNotes}
              uploadedFile={uploadedFile}
              uploadedPreview={uploadedPreview}
              onFileChange={handleFileChange}
              generatedImage={generatedImage}
              isGenerating={isGenerating}
              quoteParams={quoteParams}
              onQuoteParamsChange={setQuoteParams}
              cotizacion={cotizacionActual}
              tatuadores={tatuadores}
              artista={artistaActual}
              onGenerate={handleGenerateDesign}
              onGoToBooking={() => navigate('agendar')}
            />
          )}

          {tabActual === 'agendar' && (
            <VistaAgendar
              bookingForm={bookingForm}
              onChange={setBookingForm}
              onSubmit={handleBookAppointment}
              onBack={() => navigate('ia-cotizador')}
              quoteParams={quoteParams}
              cotizacion={cotizacionActual}
              artista={artistaActual}
              imagen={generatedImage || uploadedPreview}
              descripcion={promptText || refNotes}
              horarios={horariosActuales}
              duracionHoras={duracionActual}
              agendando={agendando}
            />
          )}

          {tabActual === 'mis-citas' && (
            <VistaMisCitas appointments={appointments} cargando={!citasListas} user={user} onCancel={cancelAppointment} onComprobante={comprobanteDeCita} onGoToStudio={() => navigate('ia-cotizador')} />
          )}

          {tabActual === 'panel-tatuador' && (
            <VistaAgendaTatuador appointments={appointments} cargando={!citasListas} onUpdateStatus={updateAppointmentStatus} onReschedule={rescheduleAppointment} />
          )}

          {tabActual === 'disenos-tatuador' && (
            <VistaDisenosTatuador designs={disenosTatuador} />
          )}

          {tabActual === 'admin-tatuadores' && (
            <VistaAdminTatuadores onNotify={notify} onSesionVencida={cerrarSesion} />
          )}

          {tabActual === 'admin-comprobantes' && <VistaVerificarComprobante />}
        </Container>
      </main>

      {tabs.length > 1 && <TabBar tabs={tabs} activeTab={tabActual} onNavigate={navigate} />}

      {viendoSeguridad && (
        <SeguridadModal usuario={user} onHide={() => setViendoSeguridad(false)} onSesion={actualizarSesion} />
      )}

      {toast}
    </>
  );
}
