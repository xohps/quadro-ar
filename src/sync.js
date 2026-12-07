// The camera picture the page shows is the very frame that the tracking measured.
//
// Left to itself, the tracking runs a few frames behind the camera: it measures a frame, and
// by the time the measurement reaches the screen the camera is showing a newer one. While the
// phone moves, the overlay is then drawn where the print was an instant ago: it slides over
// the print, and with a hand that trembles, it trembles twice as much. Nothing here can make
// the tracking faster, but the picture can wait for it. Every frame the tracking measures is
// kept and shown once its measurement is in, together with all that is drawn from it. The
// whole view then lags the camera by the tracking's own delay, but holds still on the print.
//
// This sits on two hooks of the MindAR controller: the loader it draws each frame with, which
// is handed the newest camera frame instead of the live video; and its update callback, whose
// "processDone" says that the measurement of that frame is in. Should the camera go quiet,
// this steps back until it speaks again, and the live video shows as before.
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

const SILENCE = 1500; // ms without a frame from the camera before this gives up

// True when a picture holds no light at all where the print should be.
const blank = (context) => {
  const { width, height } = context.canvas;
  return [0.5, 0.3, 0.7].every((share) => {
    const [red, green, blue, alpha] = context.getImageData(Math.floor(width * share), Math.floor(height * 0.5), 1, 1).data;
    return alpha === 0 || (red < 8 && green < 8 && blue < 8);
  });
};

// Needs the camera's video element (playing), the controller that measures it, and the
// element the camera fills. Returns null when the browser cannot tell frames apart, and then
// the page carries on with the live video.
export function createSync({ video, controller, container, hold = true }) {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || typeof video.requestVideoFrameCallback !== 'function' || typeof controller?.inputLoader?.loadInput !== 'function') {
    return null;
  }

  const surface = () => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    // Kept in memory rather than on the graphics card: these are copied from and read by
    // the tracking, and going back and forth to the card for that costs more than it saves.
    return [canvas, canvas.getContext('2d', { willReadFrequently: true })];
  };
  const [latest, latestContext] = surface(); // the newest frame the camera delivered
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

  let delivered = 0; // frames the camera has delivered
  let taken = 0; // frames handed to the tracking
  let measured = 0; // frames shown, one for each measurement
  let lastDelivery = performance.now();
  // Whether the live video is what shows, and what the tracking reads. It is so until the
  // first frame is measured, for as long as the camera has another shape, and after the camera
  // has gone quiet: the page then carries on as it would without all this, until frames come.
  let stale = false;
  let shownFrom = 0; // the first measurement whose frame may show; moved on after every gap
  let stopped = false;
  let drawing = false; // whether the last frame drawn had the measured picture under it

  const onFrame = () => {
    // The camera has another shape, as when the phone is turned: none of this fits it.
    if (video.videoWidth !== width || video.videoHeight !== height) {
      stale = true;
    } else {
      const now = performance.now();
      latestContext.drawImage(video, 0, 0, width, height);
      // The first frame can come up empty, before the camera has really started: that is no frame.
      if (delivered || !blank(latestContext)) {
        // Frames have come again after a gap. Meanwhile the live video showed, or the page was
        // away: whatever was measured before is not what is on screen, and nothing of ours
        // shows until a frame from now on has been measured.
        if (stale || now - lastDelivery > SILENCE) shownFrom = measured;
        stale = false;
        delivered++;
        lastDelivery = now;
      }
    }
    request();
  };
  const request = () => {
    if (!stopped) video.requestVideoFrameCallback(onFrame);
  };
  request();

  // The tracking keeps its last measurement and goes on showing it for the few frames it
  // takes to lose its footing altogether. Hold the picture there too, and only there.
  const settled = () => {
    const target = controller.trackingStates?.[0];
    return !hold || !target?.showing || target.isTracking;
  };
  const stepAside = interpose(controller, {
    settled,
    take: () => {
      if (!delivered || stale) return null;
      // The newest frame there is, for the measurement that is about to start.
      heldContext.drawImage(latest, 0, 0);
      taken++;
      return held;
    },
    give: () => {
      shownContext.drawImage(held, 0, 0);
      texture.needsUpdate = true;
      measured++;
    },
  });

  return {
    latest, // for tools that ask which frame the camera is on
    shown, // and which one the page is showing
    get active() {
      return drawing;
    },
    get measured() {
      return measured;
    },
    get taken() {
      return taken;
    },
    // Draws the measured frame under everything. False when there is none to draw, and the
    // live video should show instead.
    draw(renderer) {
      if (stopped) {
        drawing = false;
        return false;
      }
      // A camera that has gone quiet is left to speak for itself until it speaks again.
      if (performance.now() - lastDelivery > SILENCE) stale = true;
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
      stepAside();
      material.dispose();
      texture.dispose();
    },
  };
}
