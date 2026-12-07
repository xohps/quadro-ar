// The camera picture the page shows is the very frame that the tracking measured.
//
// Left to itself, the tracking runs a few frames behind the camera: it measures a frame, and
// by the time the measurement reaches the screen the camera is showing a newer one. While the
// phone moves, the overlay is then drawn where the print was an instant ago: it slides over
// the print, and with a hand that trembles, it trembles twice as much. Nothing here can make
// the tracking faster, but the picture can wait for it. Each time the tracking is about to
// measure, it is handed a copy of what the camera shows at that very moment instead of the
// live video, and that copy goes on screen once its measurement is in, together with all that
// is drawn from it. The whole view then lags the camera by the tracking's own delay, but holds
// still on the print.
//
// This sits on two hooks of the MindAR controller: the loader it draws each frame with, and
// its update callback, whose "processDone" says that the measurement of that frame is in.
// Should the camera take another shape or fall quiet, this steps back until it is itself
// again, and the live video shows as before.
import * as THREE from 'three';

// Which part of a frame fills a view: as "object-fit: cover" would, scaled until nothing is
// left over, as a place (x, y) and a size (w, h) in the frame's coordinates, 0 to 1.
export function cover(frameWidth, frameHeight, viewWidth, viewHeight) {
  const factor = Math.max(viewWidth / frameWidth, viewHeight / frameHeight);
  const w = viewWidth / factor / frameWidth;
  const h = viewHeight / factor / frameHeight;
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

// Sits between the controller and its frames. `take()` is asked for the frame to measure
// whenever the controller is about to draw one, and may answer null to leave things as they
// were; `give()` hears when the frame it handed over has been measured, unless `settled()`
// says that the measurement was no more than the last one repeated, which is what the tracking
// answers while it has lost its footing: then the frame is dropped and the picture waits for
// a sure one, so that nothing slides. Returns what makes it step aside.
export function interpose(controller, { take, give, settled = () => true }) {
  const { inputLoader } = controller;
  const draw = inputLoader.loadInput;
  const notify = controller.onUpdate;
  let measuring = false;
  inputLoader.loadInput = function (element) {
    const frame = take();
    measuring = frame !== null;
    return draw.call(this, measuring ? frame : element);
  };
  controller.onUpdate = (data) => {
    if (measuring && data.type === 'processDone') {
      measuring = false;
      if (settled()) give();
    }
    notify(data);
  };
  return () => {
    inputLoader.loadInput = draw;
    controller.onUpdate = notify;
  };
}

const VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const FRAGMENT = /* glsl */ `
  uniform sampler2D uPicture;
  uniform vec4 uCover;
  varying vec2 vUv;
  void main() {
    gl_FragColor = vec4(texture2D(uPicture, uCover.xy + vUv * uCover.zw).rgb, 1.0);
  }
`;

const SILENCE = 1500; // ms without a measured frame on screen before this gives up

// True when a picture holds no light at all where the print should be.
const blank = (context) => {
  const { width, height } = context.canvas;
  return [0.5, 0.3, 0.7].every((share) => {
    const [red, green, blue, alpha] = context.getImageData(Math.floor(width * share), Math.floor(height * 0.5), 1, 1).data;
    return alpha === 0 || (red < 8 && green < 8 && blue < 8);
  });
};

// Needs the camera's video element (playing), the controller that measures it, and the
// element the camera fills. Returns null when there is no camera picture to speak of yet, and
// then the page carries on with the live video.
export function createSync({ video, controller, container, hold = true }) {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || typeof controller?.inputLoader?.loadInput !== 'function') {
    return null;
  }

  const surface = () => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    // Kept in memory rather than on the graphics card: these are copied from and read by the
    // tracking, and going back and forth to the card for that costs more than it saves.
    return [canvas, canvas.getContext('2d', { willReadFrequently: true })];
  };
  const [held, heldContext] = surface(); // the frame being measured
  const [shown, shownContext] = surface(); // the frame on screen
  const texture = new THREE.CanvasTexture(shown);
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  const material = new THREE.ShaderMaterial({
    uniforms: { uPicture: { value: texture }, uCover: { value: new THREE.Vector4(0, 0, 1, 1) } },
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    depthTest: false,
    depthWrite: false,
  });
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));

  let taken = 0; // frames handed to the tracking
  let measured = 0; // frames measured, one for each put on screen
  let takenAt = 0; // when the frame being measured was taken
  let lag = 0; // how long a frame takes from the tracking's hands to the screen, in ms, smoothed
  let lit = false; // a frame with some light in it has been seen
  let lastShow = performance.now(); // when a frame of ours last went on screen
  // Whether the live video is what shows. It is so until the first frame is measured, for as
  // long as the camera has another shape, and after no frame has come for a while (the page
  // was away, or the camera fell quiet): the page then carries on as it would without all
  // this, until a frame is measured again.
  let stale = false;
  let shownFrom = 0; // the first measurement whose frame may show; moved on after every gap
  let stopped = false;
  let drawing = false; // whether the last frame drawn had the measured picture under it

  // The tracking keeps its last measurement and goes on showing it for the few frames it
  // takes to lose its footing altogether. Hold the picture there too, and only there.
  const settled = () => {
    const target = controller.trackingStates?.[0];
    return !hold || !target?.showing || target.isTracking;
  };
  const fits = () => video.videoWidth === width && video.videoHeight === height;
  const stepAside = interpose(controller, {
    settled,
    take: () => {
      // The camera has another shape, as when the phone is turned: none of this fits it, and
      // the tracking reads the live video.
      if (!fits()) {
        stale = true;
        return null;
      }
      // What the camera shows at this very moment, for the measurement that is about to start.
      heldContext.drawImage(video, 0, 0, width, height);
      taken++;
      takenAt = performance.now();
      return held;
    },
    give: () => {
      // The first frames can come up empty, before the camera has really started: those are
      // measured like any other, but not shown, and the live video stands in.
      if (!lit && blank(heldContext)) return;
      lit = true;
      // A frame has come again after a gap. Meanwhile the live video showed, or the page was
      // away: nothing measured before this moment is what is on screen, only this and later.
      if (stale) shownFrom = measured;
      stale = false;
      shownContext.drawImage(held, 0, 0);
      texture.needsUpdate = true;
      measured++;
      const now = performance.now();
      lag += (now - takenAt - lag) * 0.1;
      lastShow = now;
    },
  });

  return {
    shown, // the frame the page is showing; for tools that ask which one that is
    get active() {
      return drawing;
    },
    get measured() {
      return measured;
    },
    get taken() {
      return taken;
    },
    get lag() {
      return Math.round(lag);
    },
    // Draws the measured frame under everything. False when there is none to draw, and the
    // live video should show instead.
    draw(renderer) {
      if (stopped) {
        drawing = false;
        return false;
      }
      if (!fits()) stale = true;
      // A camera that has gone quiet is left to speak for itself until it speaks again.
      if (performance.now() - lastShow > SILENCE) stale = true;
      drawing = !stale && measured > shownFrom;
      if (!drawing) return false;
      const place = cover(width, height, container.clientWidth, container.clientHeight);
      material.uniforms.uCover.value.set(place.x, place.y, place.w, place.h);
      renderer.clear();
      renderer.render(scene, camera);
      return true;
    },
    stop() {
      stopped = true;
      drawing = false;
      stepAside();
      material.dispose();
      texture.dispose();
    },
  };
}
