// One launch per page. The inbox and connection failures can both end it early.
const launch = document.getElementById("launch");
const canvas = launch.querySelector("canvas");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
let finished = false;
let frame;
let draw;

function removeLaunch() {
  launch.remove();
  if (draw) {
    canvas.getContext("webgl2").getExtension("WEBGL_lose_context")?.loseContext();
    draw = null;
  }
}

const timeout = setTimeout(finishLaunch, 1600);

export function finishLaunch() {
  if (finished) return;
  finished = true;
  clearTimeout(timeout);
  cancelAnimationFrame(frame);
  const target = document.querySelector(".sidebar .brand-mark").getBoundingClientRect();
  if (reduced.matches || !target.width || !launch.animate) {
    removeLaunch();
    return;
  }
  if (draw) draw(1);
  const mark = canvas.hidden ? launch.querySelector("img") : canvas;
  const x = target.x + target.width / 2 - innerWidth / 2;
  const y = target.y + target.height / 2 - innerHeight / 2;
  const scale = target.width / mark.offsetWidth;
  mark.animate([{transform: "none"}, {transform: `translate(${x}px, ${y}px) scale(${scale})`}],
    {duration: 300, easing: "ease-in-out", fill: "forwards"});
  launch.animate([{background: "black"}, {background: "transparent", offset: .65}, {background: "transparent", opacity: 0}],
    320).onfinish = removeLaunch;
}

// Adapted from romacs.org's landing.mjs. The launch canvas has a fixed
// pixel budget and stops drawing as soon as the mark is assembled.
function program(gl, fragment) {
  const pipeline = gl.createProgram();
  function attach(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
    gl.attachShader(pipeline, shader);
    gl.deleteShader(shader);
  }
  attach(gl.VERTEX_SHADER, `#version 300 es
    void main() {
      vec2 uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      gl_Position = vec4(uv * 2. - 1., 0., 1.);
    }`);
  attach(gl.FRAGMENT_SHADER, fragment);
  gl.linkProgram(pipeline);
  if (!gl.getProgramParameter(pipeline, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(pipeline));
  gl.useProgram(pipeline);
  return pipeline;
}

function renderer(gl, source, field) {
  const pipeline = program(gl, source);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, field);
  const resolution = gl.getUniformLocation(pipeline, "resolution");
  const motion = gl.getUniformLocation(pipeline, "motion");
  gl.uniform3f(resolution, canvas.width, canvas.height, 1);
  return progress => {
    gl.uniform4f(motion, 12, -6, progress / 7, progress);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
}

async function start() {
  const field = new Image();
  field.src = "/field.png";
  const [response] = await Promise.all([fetch("/landing.frag"), field.decode()]);
  if (!response.ok) return;
  const source = await response.text();
  if (finished) return;
  const gl = canvas.getContext("webgl2", {alpha: false, antialias: false});
  if (!gl) return;
  draw = renderer(gl, source, field);
  const started = performance.now();
  function tick(now) {
    const progress = Math.min(1, (now - started) / 850);
    draw(progress);
    if (progress < 1) frame = requestAnimationFrame(tick);
  }
  tick(started);
  launch.querySelector("img").hidden = true;
  canvas.hidden = false;
}

if (!reduced.matches) start().catch(error => console.warn("Using static logo", error));
