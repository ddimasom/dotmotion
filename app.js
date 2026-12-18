(() => {
  const originalColors = ["#f52b88", "#e995ee", "#f8e5fb"];
  const state = {
    count: 9,
    size: 19,
    speed: 42,
    mode: "still",
    interval: 2,
    position: "spread",
    colors: [...originalColors],
    dots: [],
    videoLoaded: false,
    videoFile: null,
    videoUrl: "",
    exporting: false,
    cancelExport: false,
    nextReposition: 0,
    toastTimer: 0,
    segmenter: null,
    segmenterPromise: null,
    segmenting: false,
    maskData: null,
    maskWidth: 0,
    maskHeight: 0,
    maskHasForeground: false,
    noSilhouetteNotice: false,
    lastSegmentationAt: 0,
    lastSegmentationTime: -1,
    lastSegmentationTimestamp: 0,
  };

  const $ = (id) => document.getElementById(id);
  const stage = $("stage");
  const video = $("video");
  const overlay = $("overlay");
  const overlayContext = overlay.getContext("2d", { alpha: true });
  const backdrop = $("backdrop-dots");
  const backdropContext = backdrop.getContext("2d", { alpha: true });
  const fileInput = $("video-input");
  const countRange = $("count-range");
  const sizeRange = $("size-range");
  const speedRange = $("speed-range");
  const timeline = $("timeline");
  const downloadButton = $("download-video");
  const colorPopover = $("color-popover");
  const dotsCanvas = document.createElement("canvas");
  const dotsContext = dotsCanvas.getContext("2d");
  const maskCanvas = document.createElement("canvas");
  const maskContext = maskCanvas.getContext("2d", { willReadFrequently: true });
  const analysisCanvas = document.createElement("canvas");
  const analysisContext = analysisCanvas.getContext("2d", { willReadFrequently: true });

  function showToast(message) {
    const toast = $("toast");
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 2400);
  }

  function updateRange(input) {
    const min = Number(input.min);
    const max = Number(input.max);
    const progress = ((Number(input.value) - min) / (max - min)) * 100;
    input.style.setProperty("--progress", `${progress}%`);
  }

  function pixelRatio() { return Math.min(window.devicePixelRatio || 1, 2); }
  function ease(t) { return t * t * (3 - 2 * t); }
  function dotRadius() { return overlay.width * state.size / 100 / 2; }
  function motionDuration() { return Math.max(1300, 11200 - state.speed * 99); }
  function isSilhouetteMode() { return state.position === "inside" || state.position === "behind"; }

  function confidenceAt(x, y) {
    if (!state.maskData || !state.maskWidth || !state.maskHeight || x < 0 || x > 1 || y < 0 || y > 1) return 0;
    const column = Math.min(state.maskWidth - 1, Math.floor(x * state.maskWidth));
    const row = Math.min(state.maskHeight - 1, Math.floor(y * state.maskHeight));
    return state.maskData[row * state.maskWidth + column] || 0;
  }

  function fitsInsideSilhouette(x, y) {
    if (confidenceAt(x, y) < .57) return false;
    const radius = dotRadius();
    const samples = 16;
    for (let ring = .45; ring <= 1.01; ring += .28) {
      for (let index = 0; index < samples; index++) {
        const angle = index * Math.PI * 2 / samples;
        const sampleX = x + Math.cos(angle) * radius * ring / Math.max(overlay.width, 1);
        const sampleY = y + Math.sin(angle) * radius * ring / Math.max(overlay.height, 1);
        if (confidenceAt(sampleX, sampleY) < .52) return false;
      }
    }
    return true;
  }

  function pickSilhouettePosition(occupied = []) {
    if (!state.maskHasForeground) return { x: .5, y: .5 };
    const spacing = Math.max(dotRadius() * 1.4, 12 * pixelRatio());
    const apart = (candidate) => occupied.every((spot) => {
      const dx = (candidate.x - spot.x) * overlay.width;
      const dy = (candidate.y - spot.y) * overlay.height;
      return dx * dx + dy * dy > spacing * spacing;
    });
    for (let attempt = 0; attempt < 1600; attempt++) {
      const candidate = { x: Math.random(), y: Math.random() };
      if (fitsInsideSilhouette(candidate.x, candidate.y) && apart(candidate)) return candidate;
    }
    for (let attempt = 0; attempt < 1800; attempt++) {
      const candidate = { x: Math.random(), y: Math.random() };
      if (confidenceAt(candidate.x, candidate.y) >= .57 && apart(candidate)) return candidate;
    }
    for (let index = 0; index < state.maskData.length; index += 8) {
      if (state.maskData[index] < .57) continue;
      const pixel = Math.floor(index / state.maskWidth);
      const candidate = { x: (index % state.maskWidth + .5) / state.maskWidth, y: (pixel + .5) / state.maskHeight };
      if (apart(candidate)) return candidate;
    }
    return { x: .5, y: .5 };
  }

  function alignDotsToSilhouette() {
    if (state.position !== "inside" || !state.maskData || !state.maskHasForeground) return;
    const occupied = [];
    state.dots.forEach((dot) => {
      if (!fitsInsideSilhouette(dot.x, dot.y)) {
        const target = pickSilhouettePosition(occupied);
        dot.x = dot.fromX = dot.toX = target.x;
        dot.y = dot.fromY = dot.toY = target.y;
        dot.duration = 0;
      }
      occupied.push({ x: dot.x, y: dot.y });
    });
  }

  function paintMaskData(canvas, context, data, width, height) {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const image = context.createImageData(width, height);
    for (let index = 0; index < data.length; index++) {
      const value = Math.max(0, Math.min(1, (data[index] - .36) / .28));
      const alpha = Math.round(value * value * (3 - 2 * value) * 255);
      const pixel = index * 4;
      image.data[pixel] = 255;
      image.data[pixel + 1] = 255;
      image.data[pixel + 2] = 255;
      image.data[pixel + 3] = alpha;
    }
    context.putImageData(image, 0, 0);
  }

  async function ensureSegmenter() {
    if (state.segmenter) return state.segmenter;
    if (state.segmenterPromise) return state.segmenterPromise;
    state.segmenterPromise = (async () => {
      const version = "1.4.0";
      const packageUrl = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${version}`;
      const vision = await import(`${packageUrl}/vision_bundle.mjs`);
      const fileset = await vision.FilesetResolver.forVisionTasks(`${packageUrl}/wasm`);
      state.segmenter = await vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite",
        },
        runningMode: "VIDEO",
        outputCategoryMask: false,
        outputConfidenceMasks: true,
      });
      state.lastSegmentationAt = 0;
      return state.segmenter;
    })().catch((error) => {
      state.segmenterPromise = null;
      showToast("не удалось загрузить распознавание силуэта");
      console.error("dotmotion silhouette segmentation failed", error);
      throw error;
    });
    return state.segmenterPromise;
  }

  function processSilhouette(now) {
    if (state.exporting || !isSilhouetteMode() || !state.segmenter || !state.videoLoaded || video.readyState < 2 || state.segmenting) return;
    const changedFrame = Math.abs(video.currentTime - state.lastSegmentationTime) > .001;
    if (video.paused && state.maskData && !changedFrame) return;
    if (now - state.lastSegmentationAt < 110) return;
    state.segmenting = true;
    state.lastSegmentationAt = now;
    state.lastSegmentationTime = video.currentTime;
    state.lastSegmentationTimestamp = Math.max(Math.round(now), state.lastSegmentationTimestamp + 1);
    try {
      const sourceWidth = video.videoWidth || overlay.width;
      const sourceHeight = video.videoHeight || overlay.height;
      const scale = Math.min(1, 512 / Math.max(sourceWidth, sourceHeight));
      const analysisWidth = Math.max(1, Math.round(sourceWidth * scale));
      const analysisHeight = Math.max(1, Math.round(sourceHeight * scale));
      if (analysisCanvas.width !== analysisWidth || analysisCanvas.height !== analysisHeight) {
        analysisCanvas.width = analysisWidth;
        analysisCanvas.height = analysisHeight;
      }
      analysisContext.drawImage(video, 0, 0, analysisWidth, analysisHeight);
      state.segmenter.segmentForVideo(analysisCanvas, state.lastSegmentationTimestamp, (result) => {
        try {
          const mask = result.confidenceMasks && result.confidenceMasks[0];
          if (mask) {
            state.maskWidth = mask.width;
            state.maskHeight = mask.height;
            state.maskData = new Float32Array(mask.getAsFloat32Array());
            state.maskHasForeground = state.maskData.some((value) => value >= .57);
            paintMaskData(maskCanvas, maskContext, state.maskData, state.maskWidth, state.maskHeight);
            alignDotsToSilhouette();
            if (!state.maskHasForeground && !state.noSilhouetteNotice) {
              state.noSilhouetteNotice = true;
              showToast("в кадре не найден силуэт человека");
            } else if (state.maskHasForeground && state.noSilhouetteNotice) {
              state.noSilhouetteNotice = false;
              showToast("силуэт отслеживается");
            }
          }
        } catch (error) {
          showToast("не удалось распознать силуэт в этом видео");
          console.error("dotmotion silhouette mask failed", error);
        } finally {
          try {
            (result.confidenceMasks || []).forEach((item) => item.close && item.close());
            if (result.categoryMask && result.categoryMask.close) result.categoryMask.close();
          } catch (error) {
            console.warn("dotmotion silhouette mask cleanup failed", error);
          }
          state.segmenting = false;
        }
      });
    } catch (error) {
      state.segmenting = false;
      showToast("не удалось распознать силуэт в этом видео");
      console.error("dotmotion silhouette frame failed", error);
    }
  }

  function allowedPosition(x, y) {
    if (state.position === "inside" && state.maskData) return fitsInsideSilhouette(x, y);
    if (state.position === "center") return x > .28 && x < .72 && y > .24 && y < .76;
    if (state.position === "edges") {
      const centerX = x > .22 && x < .78;
      const centerY = y > .2 && y < .8;
      return !(centerX && centerY);
    }
    return true;
  }

  function pickPosition(occupied = []) {
    if (state.position === "inside" && state.maskData) return pickSilhouettePosition(occupied);
    const radiusX = dotRadius() / Math.max(overlay.width, 1);
    const radiusY = dotRadius() / Math.max(overlay.height, 1);
    const padX = radiusX * .7;
    const padY = radiusY * .7;
    const spacing = Math.max(dotRadius() * 1.4, 12 * pixelRatio());
    let position = { x: .5, y: .5 };
    for (let attempt = 0; attempt < 56; attempt++) {
      const candidate = {
        x: -padX + Math.random() * (1 + padX * 2),
        y: -padY + Math.random() * (1 + padY * 2),
      };
      const apart = occupied.every((spot) => {
        const dx = (candidate.x - spot.x) * overlay.width;
        const dy = (candidate.y - spot.y) * overlay.height;
        return dx * dx + dy * dy > spacing * spacing;
      });
      position = candidate;
      if (allowedPosition(candidate.x, candidate.y) && apart) break;
    }
    return position;
  }

  function makeDot(index, occupied = []) {
    const position = pickPosition(occupied);
    return { x: position.x, y: position.y, fromX: position.x, fromY: position.y, toX: position.x, toY: position.y, started: performance.now(), duration: 0, color: state.colors[index % state.colors.length] };
  }

  function setCount(nextCount) {
    state.count = Math.max(3, Math.min(60, Number(nextCount)));
    while (state.dots.length < state.count) {
      const occupied = state.dots.map((dot) => ({ x: dot.x, y: dot.y }));
      const dot = makeDot(state.dots.length, occupied);
      state.dots.push(dot);
      if (state.mode === "drift" && state.speed > 0) setTarget(dot, pickPosition(occupied), performance.now());
    }
    state.dots.length = state.count;
    state.dots.forEach((dot, index) => { dot.color = state.colors[index % state.colors.length]; });
    countRange.value = String(state.count);
    $("count-value").textContent = String(state.count);
    updateRange(countRange);
  }

  function setTarget(dot, target, now) {
    dot.fromX = dot.x;
    dot.fromY = dot.y;
    dot.toX = target.x;
    dot.toY = target.y;
    dot.started = now;
    dot.duration = motionDuration() * (.88 + Math.random() * .24);
  }

  function resetMotion() {
    const now = performance.now();
    alignDotsToSilhouette();
    if (state.mode === "drift" && state.speed > 0) {
      const occupied = [];
      state.dots.forEach((dot) => {
        const target = pickPosition(occupied);
        occupied.push(target);
        setTarget(dot, target, now);
      });
    } else {
      state.dots.forEach((dot) => {
        dot.fromX = dot.x;
        dot.fromY = dot.y;
        dot.toX = dot.x;
        dot.toY = dot.y;
        dot.duration = 0;
      });
      state.nextReposition = now + state.interval * 1000;
    }
  }

  function repositionAll(now, stayProbability = .28) {
    const occupied = [];
    const movers = [];
    state.dots.forEach((dot, index) => {
      if (Math.random() < stayProbability && allowedPosition(dot.x, dot.y)) occupied.push({ index, dot, x: dot.x, y: dot.y });
      else movers.push({ index, dot });
    });
    movers.forEach(({ index, dot }) => {
      const target = pickPosition(occupied.map((spot) => ({ x: spot.x, y: spot.y })));
      occupied.push({ index, dot, x: target.x, y: target.y });
    });
    occupied.forEach(({ dot, x, y }) => {
      dot.x = x; dot.y = y;
      dot.fromX = x; dot.fromY = y;
      dot.toX = x; dot.toY = y;
      dot.duration = 0;
    });
    state.nextReposition = now + state.interval * 1000;
  }

  function positionAt(dot, now) {
    if (!dot.duration) return;
    const progress = Math.max(0, Math.min(1, (now - dot.started) / dot.duration));
    const eased = ease(progress);
    dot.x = dot.fromX + (dot.toX - dot.fromX) * eased;
    dot.y = dot.fromY + (dot.toY - dot.fromY) * eased;
  }

  function updateDots(now) {
    if (!state.videoLoaded || state.mode === "still") return;
    if (state.mode === "reposition") {
      if (now >= state.nextReposition) repositionAll(now);
      return;
    }
    if (state.speed === 0) return;
    state.dots.forEach((dot) => positionAt(dot, now));
    state.dots.forEach((dot) => {
      if (now < dot.started + dot.duration) return;
      dot.x = dot.toX; dot.y = dot.toY;
      const occupied = state.dots.filter((other) => other !== dot).map((other) => ({ x: other.toX, y: other.toY }));
      setTarget(dot, pickPosition(occupied), now);
    });
  }

  function drawVideoOverlay(now) {
    try {
      if (state.exporting) return;
      processSilhouette(now);
      updateDots(now);
      overlayContext.clearRect(0, 0, overlay.width, overlay.height);
      if (!state.videoLoaded) return;
      if (!isSilhouetteMode()) {
        drawDots(overlayContext);
        return;
      }
      if (state.maskData) {
        resizeLayer(dotsCanvas, dotsContext);
        dotsContext.clearRect(0, 0, dotsCanvas.width, dotsCanvas.height);
        drawDots(dotsContext);
        dotsContext.globalCompositeOperation = state.position === "inside" ? "destination-in" : "destination-out";
        dotsContext.drawImage(maskCanvas, 0, 0, dotsCanvas.width, dotsCanvas.height);
        dotsContext.globalCompositeOperation = "source-over";
        overlayContext.drawImage(dotsCanvas, 0, 0);
      }
    } catch (error) {
      showToast("не удалось отобразить кружки");
      console.error("dotmotion preview frame failed", error);
    } finally {
      requestAnimationFrame(drawVideoOverlay);
    }
  }

  function resizeLayer(canvas, context) {
    if (canvas.width === overlay.width && canvas.height === overlay.height) return;
    canvas.width = overlay.width;
    canvas.height = overlay.height;
    context.globalCompositeOperation = "source-over";
  }

  function drawDots(context, dots = state.dots, width = overlay.width, height = overlay.height) {
    const radius = width * state.size / 100 / 2;
    dots.forEach((dot) => {
      context.fillStyle = dot.color;
      context.beginPath();
      context.arc(dot.x * width, dot.y * height, radius, 0, Math.PI * 2);
      context.fill();
    });
  }

  function drawBackdrop() {
    const dpr = pixelRatio();
    const width = Math.max(1, Math.round(window.innerWidth * dpr));
    const height = Math.max(1, Math.round(window.innerHeight * dpr));
    if (backdrop.width !== width || backdrop.height !== height) {
      backdrop.width = width;
      backdrop.height = height;
    }
    backdropContext.clearRect(0, 0, width, height);
    const positions = [
      [.10, .85, 0], [.123, .81, 2], [.31, .47, 1], [.364, .70, 0], [.344, .675, 2],
      [.475, .92, 1], [.58, .86, 0], [.638, .93, 0], [.603, .47, 0],
    ];
    const radius = window.innerWidth * .024;
    positions.forEach(([x, y, color]) => {
      backdropContext.fillStyle = originalColors[color];
      backdropContext.beginPath();
      backdropContext.arc(x * width, y * height, radius * dpr, 0, Math.PI * 2);
      backdropContext.fill();
    });
  }

  function resizeLayout() {
    const ratio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : .535;
    const maxWidth = window.innerWidth * (window.innerWidth <= 1100 ? .29 : .258);
    const maxHeight = window.innerHeight * .856;
    const width = Math.floor(Math.min(maxWidth, maxHeight * ratio));
    const height = width / ratio;
    stage.style.width = `${width}px`;
    stage.style.height = `${height}px`;
    stage.style.aspectRatio = `${ratio}`;

    const dpr = pixelRatio();
    const canvasWidth = Math.max(1, Math.round(stage.clientWidth * dpr));
    const canvasHeight = Math.max(1, Math.round(stage.clientHeight * dpr));
    if (overlay.width !== canvasWidth || overlay.height !== canvasHeight) {
      overlay.width = canvasWidth;
      overlay.height = canvasHeight;
      if (state.dots.length) resetMotion();
    }
    drawBackdrop();
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return "00:00";
    return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  }

  function setPlaybackState() {
    $("play-toggle").textContent = video.paused || video.ended ? "пуск" : "пауза";
  }

  function loadVideo(file) {
    if (!file || state.exporting) return;
    if (!file.type.startsWith("video/")) {
      showToast("выберите видеофайл");
      return;
    }
    if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
    state.videoFile = file;
    state.videoUrl = URL.createObjectURL(file);
    state.videoLoaded = false;
    state.maskData = null;
    state.maskWidth = 0;
    state.maskHeight = 0;
    state.maskHasForeground = false;
    state.noSilhouetteNotice = false;
    state.lastSegmentationTime = -1;
    state.lastSegmentationAt = 0;
    stage.classList.remove("has-video");
    video.pause();
    video.onloadedmetadata = () => {
      state.videoLoaded = true;
      stage.classList.add("has-video");
      $("play-toggle").disabled = false;
      timeline.disabled = false;
      downloadButton.disabled = false;
      $("duration").textContent = formatTime(video.duration);
      resizeLayout();
      showToast("видео загружено");
      if (isSilhouetteMode()) ensureSegmenter().then(() => processSilhouette(performance.now())).catch(() => {});
    };
    video.onerror = () => showToast("не удалось открыть это видео");
    video.src = state.videoUrl;
    video.load();
  }

  function updatePlayer() {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    $("current-time").textContent = formatTime(video.currentTime);
    $("duration").textContent = formatTime(video.duration);
    timeline.value = String(video.currentTime / video.duration * 1000);
    timeline.style.setProperty("--played", `${Number(timeline.value) / 10}%`);
  }

  function updatePalette() {
    document.querySelectorAll("[data-color]").forEach((button) => {
      const selected = state.colors.includes(button.dataset.color);
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    state.dots.forEach((dot, index) => { dot.color = state.colors[index % state.colors.length]; });
  }

  function updateExportDots(dots, timestamp, nextReposition, mask) {
    const saved = {
      dots: state.dots,
      maskData: state.maskData,
      maskWidth: state.maskWidth,
      maskHeight: state.maskHeight,
      maskHasForeground: state.maskHasForeground,
      nextReposition: state.nextReposition,
    };
    state.dots = dots;
    state.maskData = mask ? mask.data : null;
    state.maskWidth = mask ? mask.width : 0;
    state.maskHeight = mask ? mask.height : 0;
    state.maskHasForeground = Boolean(mask && mask.hasForeground);
    state.nextReposition = nextReposition;
    try {
      if (state.position === "inside") alignDotsToSilhouette();
      updateDots(timestamp);
      if (state.position === "inside") alignDotsToSilhouette();
      return state.nextReposition;
    } finally {
      state.dots = saved.dots;
      state.maskData = saved.maskData;
      state.maskWidth = saved.maskWidth;
      state.maskHeight = saved.maskHeight;
      state.maskHasForeground = saved.maskHasForeground;
      state.nextReposition = saved.nextReposition;
    }
  }

  function makeOutputTarget(Mediabunny, pickerResult) {
    if (!pickerResult || !pickerResult.handle) return { target: new Mediabunny.BufferTarget(), fileSystem: false };
    const { StreamTarget } = Mediabunny;
    let fileStream;
    const writable = new WritableStream({
      async start() { fileStream = await pickerResult.handle.createWritable(); },
      async write(chunk) {
        await fileStream.write({ type: "seek", position: chunk.position });
        await fileStream.write(chunk.data);
      },
      close() { return fileStream.close(); },
      abort(reason) { return fileStream.abort(reason); },
    });
    return { target: new StreamTarget(writable, { chunked: true, chunkSize: 1024 * 1024 }), fileSystem: true };
  }

  function lockExportControls() {
    const controls = [...document.querySelectorAll(".controls-panel button:not(#download-video), .controls-panel input:not(#video-input), #play-toggle, #timeline")];
    const previousStates = controls.map((control) => control.disabled);
    controls.forEach((control) => { control.disabled = true; });
    return () => controls.forEach((control, index) => { control.disabled = previousStates[index]; });
  }

  async function startDownload() {
    if (!state.videoLoaded || !state.videoFile || state.exporting) return;
    const exportFile = state.videoFile;
    state.exporting = true;
    state.cancelExport = false;
    downloadButton.textContent = "0% · стоп";
    showToast("готовлю экспорт mp4…");
    const restoreControls = lockExportControls();
    const wasPlaying = !video.paused;
    const previousTime = video.currentTime;
    video.pause();

    let output = null;
    let videoSource = null;
    let audioSource = null;
    let restorePosition = true;
    try {
      let pickerPromise = null;
      if (typeof window.showSaveFilePicker === "function") {
        try {
          pickerPromise = window.showSaveFilePicker({
            suggestedName: "dotmotion-video.mp4",
            types: [{ description: "mp4 video", accept: { "video/mp4": [".mp4"] } }],
          }).then((handle) => ({ handle })).catch((error) => ({ error }));
        } catch (error) {
          pickerPromise = Promise.resolve({ error });
        }
      }

      const Mediabunny = await import("https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/+esm");
      const pickerResult = pickerPromise ? await pickerPromise : null;
      if (pickerResult && pickerResult.error && pickerResult.error.name === "AbortError") {
        restorePosition = false;
        return;
      }
      const outputTarget = makeOutputTarget(Mediabunny, pickerResult && pickerResult.handle ? pickerResult : null);
      if (isSilhouetteMode()) await ensureSegmenter();
      if (state.cancelExport) return;

      const input = new Mediabunny.Input({
        formats: Mediabunny.ALL_FORMATS,
        source: new Mediabunny.BlobSource(exportFile),
      });
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack || !(await videoTrack.canDecode())) throw new Error("unsupported video track");
      const frameRateMetrics = await videoTrack.computeFrameRateMetrics();
      const sourceFrameRate = frameRateMetrics.underlyingFrameRate || frameRateMetrics.bestGuessFrameRate;
      const exportFrameRate = sourceFrameRate >= 45 ? 60 : 30;
      const audioTrack = await input.getPrimaryAudioTrack();
      const audioDecodable = audioTrack ? await audioTrack.canDecode() : false;
      const displayWidth = await videoTrack.getDisplayWidth();
      const displayHeight = await videoTrack.getDisplayHeight();
      const scale = Math.min(1, 1920 / Math.max(displayWidth, displayHeight));
      const width = Math.max(2, Math.floor(displayWidth * scale / 2) * 2);
      const height = Math.max(2, Math.floor(displayHeight * scale / 2) * 2);
      const mediaStart = Math.min(
        await videoTrack.getFirstTimestamp(),
        audioDecodable ? await audioTrack.getFirstTimestamp() : Infinity,
      );
      const duration = Math.max(.001, video.duration || await videoTrack.computeDuration());

      const renderCanvas = document.createElement("canvas");
      renderCanvas.width = width;
      renderCanvas.height = height;
      const renderContext = renderCanvas.getContext("2d", { alpha: false });
      const exportDotsCanvas = document.createElement("canvas");
      exportDotsCanvas.width = width;
      exportDotsCanvas.height = height;
      const exportDotsContext = exportDotsCanvas.getContext("2d", { alpha: true });
      const exportMaskCanvas = document.createElement("canvas");
      const exportMaskContext = exportMaskCanvas.getContext("2d", { willReadFrequently: true });

      output = new Mediabunny.Output({
        format: new Mediabunny.Mp4OutputFormat(),
        target: outputTarget.target,
      });
      videoSource = new Mediabunny.CanvasSource(renderCanvas, {
        codec: "avc",
        quality: new Mediabunny.Quality("high"),
        hardwareAcceleration: "prefer-hardware",
        latencyMode: "quality",
      });
      output.addVideoTrack(videoSource, { frameRate: exportFrameRate });

      if (audioDecodable) {
        audioSource = new Mediabunny.AudioSampleSource({
          codec: "aac",
          quality: new Mediabunny.Quality({ bitrate: 160000 }),
        });
        output.addAudioTrack(audioSource);
      }
      await output.start();

      if (audioSource) {
        const audioSink = new Mediabunny.AudioSampleSink(audioTrack);
        let encodedAudioSamples = 0;
        for await (const sample of audioSink.samples()) {
          if (state.cancelExport) { sample.close(); break; }
          if (sample.timestamp + sample.duration <= mediaStart || sample.timestamp >= mediaStart + duration) {
            sample.close();
            continue;
          }
          if (sample.timestamp < mediaStart) {
            sample.close();
            continue;
          }
          sample.setTimestamp(sample.timestamp - mediaStart);
          await audioSource.add(sample);
          sample.close();
          encodedAudioSamples++;
          if (encodedAudioSamples % 32 === 0) {
            const progress = Math.min(20, Math.max(0, Math.floor((sample.timestamp / duration) * 20)));
            downloadButton.textContent = `${progress}% · стоп`;
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
        }
      }
      if (state.cancelExport) {
        await output.cancel();
        return;
      }

      const sink = new Mediabunny.CanvasSink(videoTrack, { width, height, fit: "contain", poolSize: 1 });
      const exportClockStart = performance.now();
      updateDots(exportClockStart);
      const exportDots = state.dots.map((dot) => ({ ...dot, started: dot.started - exportClockStart }));
      let exportNextReposition = state.nextReposition - exportClockStart;
      const analysisScale = Math.min(1, 512 / Math.max(width, height));
      const analysisWidth = Math.max(1, Math.round(width * analysisScale));
      const analysisHeight = Math.max(1, Math.round(height * analysisScale));
      const exportAnalysisCanvas = document.createElement("canvas");
      exportAnalysisCanvas.width = analysisWidth;
      exportAnalysisCanvas.height = analysisHeight;
      const exportAnalysisContext = exportAnalysisCanvas.getContext("2d", { willReadFrequently: true });
      let renderedFrames = 0;
      const audioWarning = Boolean(audioTrack && !audioDecodable);
      const totalFrames = Math.max(1, Math.ceil(duration * exportFrameRate));
      async function* outputFrameTimestamps() {
        for (let frameIndex = 0; frameIndex < totalFrames; frameIndex++) {
          yield mediaStart + frameIndex / exportFrameRate;
        }
      }

      for await (const frame of sink.canvasesAtTimestamps(outputFrameTimestamps())) {
        if (state.cancelExport) break;
        const outputTime = renderedFrames / exportFrameRate;
        if (frame) renderContext.drawImage(frame.canvas, 0, 0, width, height);
        else renderContext.clearRect(0, 0, width, height);

        let frameMask = null;
        if (isSilhouetteMode() && frame) {
          exportAnalysisContext.drawImage(frame.canvas, 0, 0, analysisWidth, analysisHeight);
          state.lastSegmentationTimestamp = Math.max(Math.round(performance.now()), state.lastSegmentationTimestamp + 1);
          state.segmenter.segmentForVideo(exportAnalysisCanvas, state.lastSegmentationTimestamp, (result) => {
            try {
              const mask = result.confidenceMasks && result.confidenceMasks[0];
              if (mask) {
                const data = new Float32Array(mask.getAsFloat32Array());
                frameMask = { data, width: mask.width, height: mask.height, hasForeground: data.some((value) => value >= .57) };
              }
            } finally {
              try {
                (result.confidenceMasks || []).forEach((item) => item.close && item.close());
                if (result.categoryMask && result.categoryMask.close) result.categoryMask.close();
              } catch (error) {
                console.warn("dotmotion export mask cleanup failed", error);
              }
            }
          });
        }

        exportNextReposition = updateExportDots(exportDots, outputTime * 1000, exportNextReposition, frameMask);
        exportDotsContext.clearRect(0, 0, width, height);
        drawDots(exportDotsContext, exportDots, width, height);
        if (frameMask) {
          paintMaskData(exportMaskCanvas, exportMaskContext, frameMask.data, frameMask.width, frameMask.height);
          exportDotsContext.globalCompositeOperation = state.position === "inside" ? "destination-in" : "destination-out";
          exportDotsContext.drawImage(exportMaskCanvas, 0, 0, width, height);
          exportDotsContext.globalCompositeOperation = "source-over";
        } else if (state.position === "inside") {
          exportDotsContext.clearRect(0, 0, width, height);
        }
        renderContext.drawImage(exportDotsCanvas, 0, 0);
        await videoSource.add(outputTime, 1 / exportFrameRate);
        renderedFrames++;
        if (renderedFrames % 8 === 0) {
          const progressStart = audioSource ? 20 : 0;
          const progress = Math.min(99, Math.floor(progressStart + outputTime / duration * (100 - progressStart)));
          downloadButton.textContent = `${progress}% · стоп`;
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      }

      if (state.cancelExport) {
        await output.cancel();
        return;
      }
      if (!renderedFrames) throw new Error("no video frames decoded");
      videoSource.close();
      if (audioSource) audioSource.close();
      showToast("завершаю mp4…");
      await output.finalize();
      if (!outputTarget.fileSystem) {
        const blob = new Blob([outputTarget.target.buffer], { type: "video/mp4" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "dotmotion-video.mp4";
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      showToast(audioWarning ? "mp4 сохранён без звука: формат аудио не поддержан" : "видео сохранено в формате mp4");
    } catch (error) {
      if (output && output.state !== "canceled" && output.state !== "finalized") {
        try { await output.cancel(); } catch (_) { /* output cleanup is best effort */ }
      }
      if (error && error.name !== "AbortError") {
        showToast("не удалось экспортировать mp4 в этом браузере");
        console.error("dotmotion mp4 export failed", error);
      }
    } finally {
      if (restorePosition && Math.abs(video.currentTime - previousTime) > .015) {
        await new Promise((resolve) => {
          video.addEventListener("seeked", resolve, { once: true });
          video.currentTime = previousTime;
        });
      }
      if (wasPlaying) video.play().catch(() => {});
      updatePlayer();
      state.exporting = false;
      state.cancelExport = false;
      downloadButton.textContent = "скачать";
      restoreControls();
    }
  }

  document.querySelectorAll("[data-mode]").forEach((button) => button.addEventListener("click", () => {
    state.mode = button.dataset.mode;
    document.querySelectorAll("[data-mode]").forEach((option) => {
      const selected = option === button;
      option.classList.toggle("is-selected", selected);
      option.setAttribute("aria-pressed", String(selected));
    });
    $("speed-control").hidden = state.mode !== "drift";
    $("interval-control").hidden = state.mode !== "reposition";
    resetMotion();
  }));

  document.querySelectorAll("[data-interval]").forEach((button) => button.addEventListener("click", () => {
    state.interval = Number(button.dataset.interval);
    document.querySelectorAll("[data-interval]").forEach((option) => option.classList.toggle("is-selected", option === button));
    state.nextReposition = performance.now() + state.interval * 1000;
  }));

  document.querySelectorAll("[data-position]").forEach((button) => button.addEventListener("click", () => {
    state.position = button.dataset.position;
    document.querySelectorAll("[data-position]").forEach((option) => {
      const selected = option === button;
      option.classList.toggle("is-selected", selected);
      option.setAttribute("aria-pressed", String(selected));
    });
    if (state.mode === "drift") resetMotion();
    else repositionAll(performance.now(), 0);
    if (isSilhouetteMode()) {
      if (!state.videoLoaded) showToast("загрузите видео для распознавания силуэта");
      else {
        showToast("загружается распознавание силуэта");
        ensureSegmenter().then(() => processSilhouette(performance.now())).catch(() => {});
      }
    }
  }));

  $("upload-video").addEventListener("click", () => fileInput.click());
  $("upload-stage").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", (event) => {
    loadVideo(event.target.files[0]);
    event.target.value = "";
  });
  countRange.addEventListener("input", () => setCount(countRange.value));
  sizeRange.addEventListener("input", () => {
    state.size = Number(sizeRange.value);
    $("size-value").textContent = `${state.size}%`;
  });
  speedRange.addEventListener("input", () => {
    const previousSpeed = state.speed;
    const nextSpeed = Number(speedRange.value);
    const now = performance.now();
    if (state.videoLoaded && state.mode === "drift" && previousSpeed > 0) updateDots(now);
    state.speed = nextSpeed;
    $("speed-value").textContent = state.speed === 0 ? "стоп" : `${state.speed}%`;
    if (state.mode !== "drift") return;
    if (state.speed === 0) {
      state.dots.forEach((dot) => { dot.fromX = dot.x; dot.fromY = dot.y; dot.toX = dot.x; dot.toY = dot.y; dot.duration = 0; });
    } else if (previousSpeed === 0) resetMotion();
    else {
      state.dots.forEach((dot) => {
        const remaining = dot.duration ? Math.max(.08, 1 - (now - dot.started) / dot.duration) : 1;
        dot.fromX = dot.x; dot.fromY = dot.y; dot.started = now; dot.duration = motionDuration() * remaining;
      });
    }
  });

  $("color-toggle").addEventListener("click", () => {
    const open = colorPopover.hidden;
    colorPopover.hidden = !open;
    $("color-toggle").setAttribute("aria-expanded", String(open));
  });
  document.querySelectorAll("[data-color]").forEach((button) => button.addEventListener("click", () => {
    const color = button.dataset.color;
    if (state.colors.includes(color)) {
      if (state.colors.length === 1) return;
      state.colors = state.colors.filter((item) => item !== color);
    } else state.colors.push(color);
    updatePalette();
  }));
  document.addEventListener("pointerdown", (event) => {
    if (!colorPopover.hidden && !colorPopover.contains(event.target) && event.target !== $("color-toggle")) {
      colorPopover.hidden = true;
      $("color-toggle").setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !colorPopover.hidden) {
      colorPopover.hidden = true;
      $("color-toggle").setAttribute("aria-expanded", "false");
    }
  });

  downloadButton.addEventListener("click", () => {
    if (state.exporting) {
      state.cancelExport = true;
      downloadButton.textContent = "отмена…";
      showToast("останавливаю экспорт…");
    } else startDownload();
  });
  $("play-toggle").addEventListener("click", () => {
    if (!state.videoLoaded) return;
    if (video.paused) video.play(); else video.pause();
  });
  video.addEventListener("play", setPlaybackState);
  video.addEventListener("pause", setPlaybackState);
  video.addEventListener("ended", () => {
    setPlaybackState();
  });
  video.addEventListener("timeupdate", updatePlayer);
  video.addEventListener("loadeddata", () => processSilhouette(performance.now()));
  timeline.addEventListener("input", () => {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    video.currentTime = Number(timeline.value) / 1000 * video.duration;
    timeline.style.setProperty("--played", `${Number(timeline.value) / 10}%`);
  });

  ["dragenter", "dragover"].forEach((eventName) => stage.addEventListener(eventName, (event) => {
    event.preventDefault();
    stage.classList.add("is-dragging");
  }));
  ["dragleave", "drop"].forEach((eventName) => stage.addEventListener(eventName, (event) => {
    event.preventDefault();
    stage.classList.remove("is-dragging");
  }));
  stage.addEventListener("drop", (event) => loadVideo(event.dataTransfer.files[0]));
  window.addEventListener("resize", resizeLayout);

  resizeLayout();
  setCount(state.count);
  updatePalette();
  requestAnimationFrame(drawVideoOverlay);
})();
