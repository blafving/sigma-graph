import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fitView } from '../src/lib/camera.ts';

// Sigma's CJS bundle reads WebGL constants while being imported, even when
// only Camera is used. Supply the constants; no WebGL context is created here.
const webGLConstants = {
  BOOL: 1, BYTE: 1, UNSIGNED_BYTE: 1, SHORT: 1, UNSIGNED_SHORT: 1,
  INT: 1, UNSIGNED_INT: 1, FLOAT: 1,
};
globalThis.WebGL2RenderingContext = webGLConstants;
globalThis.WebGLRenderingContext = webGLConstants;
const require = createRequire(import.meta.url);
const { Camera } = require('../node_modules/sigma/dist/sigma.cjs.dev.js');

test('zero-duration fitView keeps camera state finite', () => {
  const camera = new Camera();
  camera.setState({ x: 0.2, y: 0.2, ratio: 2, angle: 0.1 });
  const sigma = { getCamera: () => camera };
  const originalNow = Date.now;
  const originalFrame = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;

  // Sigma 3 Camera.animate divides elapsed time by duration. A zero duration
  // must not be used for an immediate reset: elapsed === 0 produces NaN.
  Date.now = () => 1000;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    fitView(sigma, 0);
  } finally {
    Date.now = originalNow;
    globalThis.requestAnimationFrame = originalFrame;
    globalThis.cancelAnimationFrame = originalCancel;
  }

  assert.deepEqual(camera.getState(), { x: 0.5, y: 0.5, ratio: 1, angle: 0 });
});
