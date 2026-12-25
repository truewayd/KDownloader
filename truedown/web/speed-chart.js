// A rolling minute of observed values, shared by the queue and task views.
function createSpeedChart(id) {
  const svg = document.getElementById(id);
  const caption = svg.parentElement.querySelector(".speed-chart-caption");
  const host = id === "task-chart" ? svg.parentElement : svg;
  const samples = [];
  let source, limit = 0;
  const path = name => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", "path");
    node.setAttribute("class", name);
    node.setAttribute("vector-effect", "non-scaling-stroke");
    svg.append(node);
    return node;
  };
  path("speed-grid").setAttribute("d", "M6 7H294 M6 38H294 M6 69H294");
  const area = path("speed-area"), line = path("speed-line"), threshold = path("speed-threshold"), tip = path("speed-tip");

  function draw() {
    if (!samples.length) return;
    const peak = Math.max(...samples.map(sample => sample.value));
    const ceiling = Math.max(1, peak, limit);
    const y = value => (69 - 62 * value / ceiling).toFixed(2);
    const now = samples.at(-1).time;
    const points = samples.map(({ time, value }) => [294 - 288 * (now - time) / 60000, y(value)]);
    const curve = "M" + points.join(" L");
    line.setAttribute("d", curve);
    area.setAttribute("d", curve + " V69 H" + points[0][0] + " Z");
    tip.setAttribute("d", "M" + points.at(-1) + "h0");
    threshold.setAttribute("d", limit ? "M6 " + y(limit) + "H294" : "");
    const format = value => taskDownloadedBytes(value) + "/s";
    const label = caption.querySelector(".speed-limit");
    caption.querySelector(".speed-peak").textContent = TrueDownI18n.format("峰值 {0}", format(peak));
    if (label) label.textContent = limit ? TrueDownI18n.format("限速 {0}", format(limit)) : "";
  }

  function clear() {
    samples.length = 0;
    host.setAttribute("hidden", "");
  }

  function sample(key, value, max) {
    const time = Math.floor(performance.now() / 1000) * 1000;
    if (key == null || key !== source || (samples.length && time - samples.at(-1).time > 12000)) clear();
    source = key;
    if (key == null || document.hidden) return;
    while (samples.length && time - samples[0].time > 60000) samples.shift();
    if (samples.at(-1)?.time === time) samples.pop();
    samples.push({ time, value: Number.isFinite(value) && value > 0 ? value : 0 });
    limit = max > 0 && Number.isFinite(max) ? max : 0;
    draw();
    host.removeAttribute("hidden");
  }

  document.addEventListener("visibilitychange", () => { if (document.hidden) clear(); });
  window.addEventListener("truedown:language-changed", draw);
  return { clear, sample, setLimit(value) { if (limit !== value) { limit = value; draw(); } } };
}

const workspaceChart = createSpeedChart("workspace-chart");
const taskChart = createSpeedChart("task-chart");
