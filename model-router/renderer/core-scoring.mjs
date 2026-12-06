// Scoring fragment of client-core.mjs "core" section (issue #448): cost/speed scores, role playbook, ranking.
// It is concatenated verbatim by client-core.mjs so the golden-pinned
// CLIENT_CORE bytes stay identical.
export const CORE_SCORE = String.raw`// --- scoring ----------------------------------------------------------------

function costScore(model) {
  if (model.external) {
    if (typeof model.blendedCost !== "number") return 50;
    return Math.max(0, Math.min(100, 100 - (model.blendedCost / 8) * 100));
  }
  var table = { low: 100, byok: 100, medium: 60, high: 25, very_high: 5 };
  var value = table[model.tier];
  return typeof value === "number" ? value : 50;
}

function speedScore(model) {
  var tps = model.speed ? model.speed.outputTps : null;
  if (typeof tps !== "number" || !isFinite(tps)) return null;
  return Math.max(0, Math.min(100, (tps / 200) * 100));
}

/**
 * Roles and what each one is judged on. "keys" are benchmark capabilities,
 * "weights" say how much quality, cost and speed matter for that role.
 */
var ROLE_PLAYBOOK = [
  { type: "explore", keys: ["total"], weights: { capability: 0.35, cost: 0.5, speed: 0.15 } },
  { type: "task", keys: ["total", "agent"], weights: { capability: 0.6, cost: 0.3, speed: 0.1 } },
  { type: "general-purpose", keys: ["total", "agent", "tau"], weights: { capability: 0.65, cost: 0.25, speed: 0.1 } },
  { type: "code-review", keys: ["coding", "liveCodeBench"], weights: { capability: 0.9, cost: 0.05, speed: 0.05 } },
  { type: "research", keys: ["tau", "agent", "total"], weights: { capability: 0.6, cost: 0.3, speed: 0.1 } },
  { type: "security-review", keys: ["reasoning", "total"], weights: { capability: 0.85, cost: 0.1, speed: 0.05 } }
];

// Mutated in place so lang switches update every card that holds a reference.
function refreshRolePlaybook() {
  ROLE_PLAYBOOK[0].what = L("Busca y lee muchos archivos. Mucho volumen y poca profundidad.", "Searches and reads many files. High volume, low depth.");
  ROLE_PLAYBOOK[0].why = L("Se lanza decenas de veces por tarea, así que manda el precio. La calidad solo tiene que bastar para no perder el hilo.", "Runs dozens of times per task, so price rules. Quality just needs to not lose the thread.");
  ROLE_PLAYBOOK[1].what = L("Ejecuta una tarea acotada de principio a fin.", "Executes a bounded task end to end.");
  ROLE_PLAYBOOK[1].why = L("El equilibrio: se repite mucho, pero un fallo obliga a repetir el trabajo entero.", "The balance: it runs often, but one failure means redoing the whole job.");
  ROLE_PLAYBOOK[2].what = L("Trabajo abierto que puede necesitar herramientas y varios pasos.", "Open-ended work that may need tools and several steps.");
  ROLE_PLAYBOOK[2].why = L("Además de razonar tiene que saber encadenar llamadas a herramientas sin perderse.", "Besides reasoning, it must chain tool calls without getting lost.");
  ROLE_PLAYBOOK[3].what = L("Lee un cambio y busca fallos reales.", "Reads a change and hunts for real defects.");
  ROLE_PLAYBOOK[3].why = L("Aquí sí compensa pagar: un fallo que se escapa cuesta mucho más que la diferencia de precio.", "Paying pays off here: a missed bug costs far more than the price gap.");
  ROLE_PLAYBOOK[4].what = L("Investiga en la web y en el repositorio, y sintetiza.", "Researches the web and the repository, then synthesizes.");
  ROLE_PLAYBOOK[4].why = L("Son muchas llamadas encadenadas: importa la fiabilidad siguiendo instrucciones con herramientas.", "Many chained calls: reliability following instructions with tools matters.");
  ROLE_PLAYBOOK[5].what = L("Busca vulnerabilidades explotables.", "Hunts for exploitable vulnerabilities.");
  ROLE_PLAYBOOK[5].why = L("El caso donde el razonamiento profundo pesa más que el precio. Mejor el modelo más capaz que tengas.", "The case where deep reasoning outweighs price. Use the most capable model you have.");
}
langRefreshers.push(refreshRolePlaybook);
refreshRolePlaybook();

function rolePlaybook(type) {
  for (var i = 0; i < ROLE_PLAYBOOK.length; i++) {
    if (ROLE_PLAYBOOK[i].type === type) return ROLE_PLAYBOOK[i];
  }
  return {
    type: type,
    what: L("Subagente personalizado.", "Custom subagent."),
    keys: ["total"],
    weights: { capability: 0.6, cost: 0.3, speed: 0.1 },
    why: L("Sin perfil propio: se juzga por nota global, precio y velocidad.", "No dedicated profile: judged by overall score, price, and speed.")
  };
}

function rankFor(playbook) {
  var keys = playbook.keys;
  var rows = activeModels().map(function (model) {
    var raw = {};
    keys.forEach(function (key) {
      var value = model.bench ? model.bench[key] : null;
      if (typeof value === "number" && isFinite(value)) raw[key] = value;
    });
    var values = Object.keys(raw).map(function (key) { return raw[key]; });
    return {
      model: model,
      raw: raw,
      capabilityRaw: values.length ? mean(values, null) : null,
      cost: costScore(model),
      speed: speedScore(model)
    };
  });

  // Each benchmark key is normalised against the widest set we have — the
  // public leaderboard plus the user's own models — and a model is only ever
  // compared on a key against other models that report that same key. Averaging
  // raw scores across keys was unsound: with uneven coverage a mid model
  // measured on liveCodeBench could outrank a stronger one measured on coding.
  var keyScales = {};
  keys.forEach(function (key) {
    var values = [];
    (benchRows || []).forEach(function (row) {
      var value = row.bench ? row.bench[key] : null;
      if (typeof value === "number" && isFinite(value)) values.push(value);
    });
    rows.forEach(function (row) {
      if (typeof row.raw[key] === "number") values.push(row.raw[key]);
    });
    keyScales[key] = values.length
      ? { min: Math.min.apply(null, values), max: Math.max.apply(null, values) }
      : null;
  });

  var knownRaw = rows
    .map(function (row) { return row.capabilityRaw; })
    .filter(function (value) { return typeof value === "number" && isFinite(value); });

  // A model with no benchmark data must not win by omission. Dropping the
  // capability term made every cheap unmeasured model top every ranking, which
  // reads as "this is the best model for security review" when the truth is
  // "we have no idea". Unknown axes get the average of the models we do know,
  // so the score stays comparable, and the row is flagged as estimated.
  var capabilityFallback = mean(knownRaw, 50);
  var speedFallback = mean(rows.map(function (row) { return row.speed; }), 50);

  rows.forEach(function (row) {
    var parts = Object.keys(row.raw).map(function (key) {
      var scale = keyScales[key];
      if (!scale) return null;
      var span = scale.max - scale.min;
      return span > 0 ? ((row.raw[key] - scale.min) / span) * 100 : 50;
    }).filter(function (value) { return typeof value === "number"; });

    row.estimated = !parts.length;
    row.speedEstimated = row.speed === null;
    row.capability = parts.length ? mean(parts, 50) : capabilityFallback;
    row.score =
      row.capability * playbook.weights.capability +
      row.cost * playbook.weights.cost +
      (row.speed === null ? speedFallback : row.speed) * playbook.weights.speed;
  });

  return rows.sort(function (a, b) { return b.score - a.score; });
}

// Average of the finite values, or the fallback when there are none.
function mean(values, fallback) {
  var known = values.filter(function (value) { return typeof value === "number" && isFinite(value); });
  if (!known.length) return fallback;
  return known.reduce(function (a, b) { return a + b; }, 0) / known.length;
}
`;
