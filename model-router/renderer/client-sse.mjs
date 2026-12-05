// Client section "SSE live updates" (extracted from client-actions.mjs, issue #336).
// EventSource connection with client-side exponential backoff (#177), token-in-query
// URL (#197), the stale-token banner (#214, #236) and the page-lifecycle teardown
// (#194). Embedded verbatim in the canvas script: one String.raw block, no interpolation.
export const CLIENT_SSE = String.raw`// Issue #177: SSE live updates con reconexión gestionada por el cliente.
// Un status != 200 (p. ej. el 503 por límite de conexiones del servidor) es un
// error FATAL para EventSource: la fuente pasa a CLOSED y NO se reconecta sola,
// asi que un EventSource pelado sin onerror dejaba la pestaña rechazada
// muerta para siempre. El backoff vive ahora en el cliente: exponencial
// (1s, 2s, 4s, ... con tope ~60s), reiniciado tras una apertura correcta.
// El calculo del retardo es una funcion pura para poder unit-testearla
// (ver test/sse-connection-limit.test.mjs).
// Issue #197: /events exige el token de la instancia. EventSource no puede
// enviar headers custom, asi que se pasa como query param ?token=… con el mismo
// valor que el header X-Router-Token de los POST; el servidor lo compara en
// tiempo constante y lo redacta de cualquier log.
function sseReconnectDelayMs(attempt) {
  var n = Number(attempt) > 0 ? Math.floor(Number(attempt)) : 1;
  var delay = 1000 * Math.pow(2, n - 1);
  return delay > 60000 ? 60000 : delay;
}

function sseUrl() {
  return "/events?token=" + encodeURIComponent(ROUTER_TOKEN || "");
}

// Issue #214: tras reiniciar el servidor, BOOT.routerToken queda rancio y
// /events responde 403: cada reconexion del backoff de #177 vuelve a un CLOSED
// fatal y el cliente reintenta con el mismo token viejo para siempre, con la UI
// obsoleta y sin avisar. Tras SSE_GIVE_UP_AFTER_FAILURES rechazos consecutivos
// sin ninguna apertura correcta, el cliente se rinde y muestra un banner unico
// con la misma guia del path fetch (friendlyError 401/403): reabrir el panel.
// El token nunca aparece en el aviso. Una apertura correcta (o el regreso desde
// bfcache) oculta el banner y rearma el contador, asi que no hay bucle de aviso
// ni de reconexion infinito.
var SSE_GIVE_UP_AFTER_FAILURES = 5;
var sseStaleBannerShown = false;

function sseStaleTokenText() {
  return L("La conexion en vivo del panel se perdio tras varios reintentos. ",
           "The panel's live connection was lost after several retries. ") +
         friendlyError({ status: 403 });
}

// Issue #236: el DOM es la fuente de verdad del banner. El booleano
// sseStaleBannerShown se mantiene como espejo para los consumidores externos,
// pero show/hide reconcilian siempre con los nodos reales: si otro componente
// quito el nodo sin avisar, show() vuelve a insertarlo; si quedo un nodo
// obsoleto (o duplicado) pese al flag, hide() los barre todos. show() NUNCA
// inserta un segundo banner vivo: en su lugar refresca el texto del nodo
// conectado, con lo que el aviso nunca queda desincronizado del estado real.
function sseStaleBannerConnected(node) {
  if (!node) return false;
  // En un documento real, getElementById solo devuelve nodos conectados. Para
  // stubs de test sin ownerDocument se asume conectado si sigue en un padre.
  if (typeof node.isConnected !== "undefined") return !!node.isConnected;
  return !!node.parentNode;
}

function sseStaleBannerNodes() {
  var nodes = [];
  try {
    var byId = document.getElementById("sseStaleBanner");
    if (byId && sseStaleBannerConnected(byId)) nodes.push(byId);
    var all = document.querySelectorAll("[data-sse-stale-banner]");
    for (var i = 0; i < all.length; i += 1) {
      if (sseStaleBannerConnected(all[i]) && nodes.indexOf(all[i]) === -1) nodes.push(all[i]);
    }
  } catch (ignored) { /* document sin support: nada que reconciliar */ }
  return nodes;
}

function sseShowStaleBanner() {
  if (typeof document === "undefined") return;
  var live = sseStaleBannerNodes();
  if (live.length > 0) {
    // El banner ya esta en el DOM: reconcilia el flag con la realidad y
    // refresca el texto (podria estar obsoleto) en lugar de duplicar nodos.
    var first = live[0];
    var text = sseStaleTokenText();
    if (first.textContent !== text) first.textContent = text;
    for (var i = 1; i < live.length; i += 1) {
      if (live[i].parentNode) live[i].parentNode.removeChild(live[i]);
    }
    sseStaleBannerShown = true;
    return;
  }
  sseStaleBannerShown = true;
  var banner = document.createElement("div");
  banner.id = "sseStaleBanner";
  banner.className = "banner";
  banner.setAttribute("data-sse-stale-banner", "");
  banner.setAttribute("role", "alert");
  banner.textContent = sseStaleTokenText();
  var status = document.getElementById("status");
  var host = status && status.parentNode ? status.parentNode : document.body;
  if (host) host.append(banner);
}

function sseHideStaleBanner() {
  if (typeof document === "undefined") {
    sseStaleBannerShown = false;
    return;
  }
  // Se ejeca aunque el flag estuviera en false: un nodo huerfano (otro
  // componente movio el banner, o el flag se desincronizo) tambien debe morir.
  var nodes = sseStaleBannerNodes();
  for (var i = 0; i < nodes.length; i += 1) {
    if (nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i]);
  }
  sseStaleBannerShown = false;
}

(function connectEvents() {
  var sseAttempt = 0;
  var sseTimer = null;
  var sseSource = null;
  var sseStopped = false;
  function scheduleReconnect() {
    if (sseTimer) clearTimeout(sseTimer);
    sseTimer = null;
    sseAttempt = sseAttempt + 1;
    // Issue #214: rechazos consecutivos sin abrir = token rancio (servidor
    // reiniciado). Dejar de marcar el numero y avisar una sola vez.
    if (sseAttempt >= SSE_GIVE_UP_AFTER_FAILURES) {
      sseStopped = true;
      sseShowStaleBanner();
      return;
    }
    sseTimer = setTimeout(open, sseReconnectDelayMs(sseAttempt));
  }
  // Issue #194: el backoff de #177 deja un setTimeout pendiente que sobrevivía
  // al cierre del panel. stop() cancela el timer y cierra la fuente viva; es
  // idempotente porque pagehide y unload pueden dispararse ambos en el mismo
  // cierre de página.
  function stop() {
    if (sseTimer) {
      clearTimeout(sseTimer);
      sseTimer = null;
    }
    if (sseSource) {
      try { sseSource.close(); } catch (ignored) {}
      sseSource = null;
    }
  }
  function open() {
    var events;
    try {
      events = new EventSource(sseUrl());
    } catch (error) {
      return; /* SSE unsupported: the page still works, just not live */
    }
    sseSource = events;
    // Apertura correcta: el stream esta vivo, se resetea el backoff y, si el
    // aviso de token rancio estaba visible, ya no procede (issue #214).
    events.onopen = function () { sseAttempt = 0; sseHideStaleBanner(); };
    events.addEventListener("routing", function (event) {
      sseAttempt = 0;
      if (dirty) return;
      try {
        var data = JSON.parse(event.data);
        // El servidor emite { routing, revision }; se acepta tambien el routing
        // crudo para no romper con versiones anteriores del evento.
        var next = data && data.routing ? data.routing : data;
        state = next;
        savedRouting = cloneConfig(next);
        if (data && typeof data.revision === "string") routingRevision = data.revision;
        // Issue #181: sync the routers undo chip from the broadcast depth. Guarded so
        // a page without the routers tab loaded still consumes the routing push.
        if (typeof applyBroadcastRoutersUndos === "function") applyBroadcastRoutersUndos(data);
        renderAll();
      } catch (error) { /* ignore malformed push */ }
    });
    events.onerror = function () {
      // EventSource.CLOSED => error fatal (status != 200, p. ej. el 503 por
      // limite): el navegador NO reintenta, asi que lo hacemos nosotros con
      // backoff. CONNECTING => el navegador ya esta reintentando solo; no lo
      // duplicamos.
      if (events.readyState === EventSource.CLOSED) {
        try { events.close(); } catch (ignored) {}
        if (sseSource === events) sseSource = null;
        // Issue #194: tras el cierre de pagina no se rearma nada.
        if (!sseStopped) scheduleReconnect();
      }
    };
  }
  open();
  // Issue #194: ciclo de vida de la pagina. pagehide cubre el cierre del panel
  // y el paso a bfcache; unload es el respaldo en navegadores sin pagehide.
  // leavePage marca el cierre para que un onerror tardio no rearma el backoff.
  // pageshow con persisted reabre el stream: la pagina vuelta del bfcache ya
  // tiene la fuente cerrada por el navegador y el timer cancelado aqui.
  function leavePage() {
    sseStopped = true;
    stop();
  }
  window.addEventListener("pagehide", leavePage);
  window.addEventListener("unload", leavePage);
  window.addEventListener("pageshow", function (event) {
    if (!event || !event.persisted) return;
    sseStopped = false;
    sseAttempt = 0;
    sseHideStaleBanner();
    open();
  });
})();`;
