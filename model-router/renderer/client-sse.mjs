// Client section "SSE live updates" (extracted from client-actions.mjs, issue #336).
// Fetch-based SSE connection with client-side exponential backoff (#177), token
// in the Authorization header (#467, replacing the #197 ?token= query param),
// the stale-token banner (#214, #236) and the page-lifecycle teardown (#194).
// Embedded verbatim in the canvas script: one String.raw block, no interpolation.
export const CLIENT_SSE = String.raw`// Issue #177: SSE live updates con reconexión gestionada por el cliente.
// Un status != 200 (p. ej. el 503 por límite de conexiones del servidor) no
// debe abrir el stream: la respuesta se descarta y el backoff del cliente
// reintenta más tarde. Antes esto vivía en EventSource, que además no podía
// mandar headers custom (de ahí el ?token= de #197); con fetch() el token
// viaja en Authorization y el stream se lee a mano del ReadableStream.
// El backoff es exponencial (1s, 2s, 4s, ... con tope ~60s), se reinicia tras
// una apertura correcta. El calculo del retardo es una funcion pura para poder
// unit-testearla (ver test/sse-connection-limit.test.mjs).
// Issue #467: /events exige el token de la instancia en el header
// Authorization: Bearer … (el mismo valor que el header X-Router-Token de los
// POST). El token NO va en la URL: los query params se filtran en logs y
// proxies. El servidor lo compara en tiempo constante.
function sseReconnectDelayMs(attempt) {
  var n = Number(attempt) > 0 ? Math.floor(Number(attempt)) : 1;
  var delay = 1000 * Math.pow(2, n - 1);
  return delay > 60000 ? 60000 : delay;
}

function sseUrl() {
  return "/events";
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

// Issue #467: EventSource no soporta headers custom, asi que el stream se
// abre con fetch() (Authorization: Bearer …) y se parsea el SSE a mano desde
// el ReadableStream. Cada apertura vive en un "handle" propio: abortarlo o
// reemplazarlo marca handle.dead, y los callbacks tardíos de una apertura
// vieja se descartan (nunca interfieren con la conexión actual).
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
  // al cierre del panel. stop() cancela el timer y aborta la apertura viva; es
  // idempotente porque pagehide y unload pueden dispararse ambos en el mismo
  // cierre de página.
  function stop() {
    if (sseTimer) {
      clearTimeout(sseTimer);
      sseTimer = null;
    }
    if (sseSource) {
      sseSource.dead = true;
      try { sseSource.controller.abort(); } catch (ignored) {}
      sseSource = null;
    }
  }
  function handleFailure(handle) {
    if (handle.dead) return;
    if (sseSource === handle) sseSource = null;
    // Issue #194: tras el cierre de pagina no se rearma nada.
    if (!sseStopped) scheduleReconnect();
  }
  function dispatchRouting(data) {
    sseAttempt = 0;
    if (dirty) return;
    try {
      // El servidor emite { routing, revision }; se acepta tambien el routing
      // crudo para no romper con versiones anteriores del evento.
      var next = data && data.routing ? data.routing : data;
      // Issue #711: fallback defensivo — solo un objeto plano no-nulo es un
      // estado valido; cualquier otra forma (string, array, null, JSON raro)
      // se descarta sin pisar el estado, savedRouting ni la revision. El
      // contrato versionado vive en renderer/message-contract.mjs.
      if (!next || typeof next !== "object" || Array.isArray(next)) return;
      state = next;
      savedRouting = cloneConfig(next);
      if (data && typeof data.revision === "string") routingRevision = data.revision;
      // Issue #181: sync the routers undo chip from the broadcast depth. Guarded so
      // a page without the routers tab loaded still consumes the routing push.
      if (typeof applyBroadcastRoutersUndos === "function") applyBroadcastRoutersUndos(data);
      renderAll();
    } catch (error) { /* ignore malformed push */ }
  }
  // Parsea un frame SSE (ya sin el separador "\n\n"). Ignora comentarios (":")
  // y el hint "retry:" del servidor: el backoff lo controla el cliente (#177).
  function handleFrame(frame) {
    var type = "";
    var lines = frame.split("\n");
    var dataLines = [];
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      if (line.charAt(line.length - 1) === "\r") line = line.slice(0, -1);
      if (!line || line.charAt(0) === ":") continue;
      var colon = line.indexOf(":");
      var field = colon === -1 ? line : line.slice(0, colon);
      var value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.charAt(0) === " ") value = value.slice(1);
      if (field === "event") type = value;
      else if (field === "data") dataLines.push(value);
    }
    // Issue #711: todo tipo de evento fuera del contrato (renderer/
    // message-contract.mjs) se descarta en silencio: el canvas sigue vivo con
    // el ultimo estado conocido ante mensajes desconocidos o malformados.
    if (type !== "routing" || dataLines.length === 0) return;
    var payload;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch (error) { return; /* ignore malformed push */ }
    dispatchRouting(payload);
  }
  function readStream(handle, body) {
    if (!body || typeof body.getReader !== "function") {
      handleFailure(handle);
      return;
    }
    var reader = body.getReader();
    var decoder = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;
    var buffer = "";
    function pump() {
      reader.read().then(function (result) {
        if (handle.dead) { try { reader.cancel(); } catch (ignored) {} return; }
        if (result.done) { handleFailure(handle); return; }
        buffer += decoder ? decoder.decode(result.value, { stream: true }) : String(result.value || "");
        var sep;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          handleFrame(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
        }
        pump();
      }, function () { handleFailure(handle); });
    }
    pump();
  }
  function open() {
    var handle = {
      dead: false,
      controller: typeof AbortController !== "undefined" ? new AbortController() : null
    };
    sseSource = handle;
    var promise;
    try {
      promise = fetch(sseUrl(), {
        headers: { Authorization: "Bearer " + (ROUTER_TOKEN || "") },
        signal: handle.controller ? handle.controller.signal : undefined
      });
    } catch (error) {
      return; /* fetch unavailable: the page still works, just not live */
    }
    promise.then(function (response) {
      if (handle.dead) return;
      // Status != 200 (403 token rancio, 503 limite): el stream no abre, se
      // descarta el body y el backoff reintenta (#177/#214).
      if (!response || !response.ok) {
        handleFailure(handle);
        return;
      }
      // Apertura correcta: el stream esta vivo, se resetea el backoff y, si el
      // aviso de token rancio estaba visible, ya no procede (issue #214).
      sseAttempt = 0;
      sseHideStaleBanner();
      readStream(handle, response.body);
    }, function () { handleFailure(handle); });
  }
  open();
  // Issue #194: ciclo de vida de la pagina. pagehide cubre el cierre del panel
  // y el paso a bfcache; unload es el respaldo en navegadores sin pagehide.
  // leavePage marca el cierre para que una respuesta tardia no rearme el backoff.
  // pageshow con persisted reabre el stream: la pagina vuelta del bfcache ya
  // tiene la apertura abortada por el navegador y el timer cancelado aqui.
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
