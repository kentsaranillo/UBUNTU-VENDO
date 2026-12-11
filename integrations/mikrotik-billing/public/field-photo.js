/* KINGSLINK field-photo evidence helper.
 * Keeps field captures small enough for weak mobile links and burns the capture
 * facts into the pixels. Callers should also send `meta` to the API so reports
 * can query the values without attempting to read text back from the image. */
(function (root) {
  'use strict';

  let lastOrientation = null;
  let orientationWatching = false;

  function finite(value) {
    return value == null || value === '' || !Number.isFinite(+value) ? null : +value;
  }

  function normalizeHeading(value) {
    const n = finite(value);
    return n == null ? null : ((n % 360) + 360) % 360;
  }

  function compassPoint(value) {
    const n = normalizeHeading(value);
    if (n == null) return '';
    return ['N','NE','E','SE','S','SW','W','NW'][Math.round(n / 45) % 8];
  }

  function orientationEvent(e) {
    const iosHeading = finite(e && e.webkitCompassHeading);
    const alpha = finite(e && e.alpha);
    const azimuth = iosHeading == null ? (alpha == null ? null : normalizeHeading(360 - alpha)) : normalizeHeading(iosHeading);
    lastOrientation = { azimuth, pitch: finite(e && e.beta), roll: finite(e && e.gamma), capturedAt: Date.now() };
  }

  function watchOrientation() {
    if (orientationWatching || !root.addEventListener) return;
    orientationWatching = true;
    root.addEventListener('deviceorientationabsolute', orientationEvent, true);
    root.addEventListener('deviceorientation', orientationEvent, true);
  }

  async function requestOrientationPermission() {
    const Sensor = root.DeviceOrientationEvent;
    try {
      if (Sensor && typeof Sensor.requestPermission === 'function') {
        const result = await Sensor.requestPermission();
        if (result !== 'granted') return false;
      }
      watchOrientation();
      return true;
    } catch (_) { return false; }
  }

  function orientation(maxAgeMs) {
    watchOrientation();
    return lastOrientation && Date.now() - lastOrientation.capturedAt <= (maxAgeMs || 30000) ? { ...lastOrientation } : null;
  }

  function localStamp(value) {
    const d = value instanceof Date ? value : (value ? new Date(value) : new Date());
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function position(timeout) {
    return new Promise(resolve => {
      if (!root.navigator || !root.navigator.geolocation || !root.isSecureContext) return resolve(null);
      root.navigator.geolocation.getCurrentPosition(p => resolve({
        lat: +p.coords.latitude,
        lng: +p.coords.longitude,
        accuracy: Number.isFinite(+p.coords.accuracy) ? +p.coords.accuracy : null,
        altitude: finite(p.coords.altitude),
        altitudeAccuracy: finite(p.coords.altitudeAccuracy),
        heading: normalizeHeading(p.coords.heading),
        speed: finite(p.coords.speed),
        source: 'Live phone GPS'
      }), () => resolve(null), { enableHighAccuracy: true, timeout: timeout || 15000, maximumAge: 0 });
    });
  }

  function read(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error('Cannot read image'));
      r.readAsDataURL(file);
    });
  }

  function load(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Unsupported image'));
      img.src = src;
    });
  }

  function clean(value, fallback) {
    const s = String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    return (s || fallback || '').slice(0, 180);
  }

  function fit(ctx, value, maxWidth) {
    let s = clean(value, '');
    if (!s || ctx.measureText(s).width <= maxWidth) return s;
    while (s.length > 8 && ctx.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
    return s + '…';
  }

  async function watermark(file, options) {
    options = options || {};
    if (!file || !/^image\//i.test(file.type || '')) throw new Error('Choose an image');
    const capturedAt = options.capturedAt || localStamp();
    const gps = options.gps && Number.isFinite(+options.gps.lat) && Number.isFinite(+options.gps.lng) ? {
      lat: +options.gps.lat,
      lng: +options.gps.lng,
      accuracy: options.gps.accuracy == null ? null : +options.gps.accuracy,
      altitude: finite(options.gps.altitude),
      altitudeAccuracy: finite(options.gps.altitudeAccuracy),
      heading: normalizeHeading(options.gps.heading),
      source: clean(options.gps.source, 'GPS')
    } : null;
    const sensor = options.orientation || orientation();
    const azimuth = normalizeHeading(sensor && sensor.azimuth != null ? sensor.azimuth : (gps && gps.heading));
    const pitch = finite(sensor && sensor.pitch);
    const src = await read(file);
    const img = await load(src);
    const max = Math.max(640, +(options.maxDim || 1600));
    const scale = Math.min(1, max / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
    const width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, width, height);

    const pad = Math.max(12, Math.round(width * 0.018));
    const font = Math.max(14, Math.round(Math.min(width * 0.025, height * 0.026)));
    const small = Math.max(12, Math.round(font * 0.88));
    const line = Math.round(font * 1.22);
    const capturedDisplay = (() => { const raw=String(capturedAt),d = new Date(raw.replace(' ', 'T')), p = n => String(n).padStart(2, '0'); return Number.isNaN(d.getTime()) ? raw : `${p(d.getDate())}-${p(d.getMonth()+1)}-${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; })();
    const altitude = gps && gps.altitude != null ? `${gps.altitude.toFixed(2)}${gps.altitudeAccuracy == null ? '' : ` ±${gps.altitudeAccuracy.toFixed(1)}`} m` : 'unavailable';
    const lines = [
      { text: clean(options.label, 'KINGSLINK FIELD PHOTO'), size: font, bold: true },
      { text: `Latitude: ${gps ? gps.lat.toFixed(6) : 'unavailable'}`, size: small, bold: true },
      { text: `Longitude: ${gps ? gps.lng.toFixed(6) : 'unavailable'}`, size: small, bold: true },
      { text: `Elevation: ${altitude}`, size: small, bold: true },
      { text: `Accuracy: ${gps && gps.accuracy != null ? gps.accuracy.toFixed(2)+' m' : 'unavailable'}`, size: small, bold: true },
      { text: `Azimuth: ${azimuth == null ? 'unavailable' : Math.round(azimuth)+'° ('+compassPoint(azimuth)+')'}`, size: small, bold: true },
      { text: `Pitch: ${pitch == null ? 'unavailable' : pitch.toFixed(1)+'°'}`, size: small, bold: true },
      { text: `Time: ${capturedDisplay}`, size: small, bold: true },
      { text: `${gps ? clean(gps.source, 'GPS') : 'GPS unavailable'}${options.location ? ' · ' + clean(options.location, '') : ''}`, size: small }
    ];
    const band = pad * 2 + line * lines.length;
    const top = Math.max(0, height - band);
    const boxWidth = Math.min(width, Math.max(Math.round(width * .72), 520));
    ctx.fillStyle = 'rgba(255,255,255,.82)'; ctx.fillRect(0, top, boxWidth, band);
    ctx.fillStyle = '#050505'; ctx.textBaseline = 'top';
    let y = top + pad;
    for (const item of lines) {
      ctx.font = `${item.bold ? '800' : '600'} ${item.size}px Arial, sans-serif`;
      ctx.fillText(fit(ctx, item.text, boxWidth - pad * 2), pad, y);
      y += line;
    }
    return {
      dataUrl: canvas.toDataURL('image/jpeg', options.quality == null ? 0.82 : +options.quality),
      meta: { captured_at: capturedAt, gps_lat: gps && gps.lat, gps_lng: gps && gps.lng,
        gps_accuracy_m: gps && gps.accuracy, gps_source: gps ? gps.source : 'unavailable',
        gps_altitude_m: gps && gps.altitude, gps_altitude_accuracy_m: gps && gps.altitudeAccuracy,
        gps_azimuth_deg: azimuth, device_pitch_deg: pitch,
        location_label: clean(options.location, ''), watermarked: true }
    };
  }

  watchOrientation();
  root.FieldPhoto = Object.freeze({ localStamp, position, orientation, requestOrientationPermission, watermark });
})(window);
