(() => {
  const $ = (id) => document.getElementById(id);

  let activeInputTab = 'file';
  let fileBase64 = '';
  let challengeToken = '';
  let lastResult = null;

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function showStatus(type, msg) {
    const box = $('statusBox');
    box.className = `notice ${type}`;
    box.textContent = msg;
    box.classList.remove('hidden');
  }

  async function loadChallenge() {
    try {
      const res = await fetch('/api/demo/challenge', { cache: 'no-store' });
      const data = await res.json();
      challengeToken = data.token;
      $('challengeImg').src = data.svgDataUri;
      $('challengeAnswer').value = '';
    } catch {
      showStatus('err', 'Failed to load human verification puzzle.');
    }
  }

  function setInputFile(file) {
    if (!file) return;
    $('fileMeta').textContent = `${file.name} (${formatBytes(file.size)})`;
    $('vercelPayloadWarn').classList.toggle('hidden', file.size <= 3_100_000);

    const reader = new FileReader();
    reader.onload = () => {
      fileBase64 = typeof reader.result === 'string' ? reader.result : '';
    };
    reader.readAsDataURL(file);
  }

  document.querySelectorAll('[data-input-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeInputTab = btn.dataset.inputTab;
      document.querySelectorAll('[data-input-tab]').forEach((b) =>
        b.classList.toggle('active', b === btn),
      );
      $('fileInputPane').classList.toggle('hidden', activeInputTab !== 'file');
      $('urlInputPane').classList.toggle('hidden', activeInputTab !== 'url');
    });
  });

  const dropzone = $('dropzone');
  const filePicker = $('filePicker');
  dropzone.addEventListener('click', () => filePicker.click());
  filePicker.addEventListener('change', (e) => setInputFile(e.target.files?.[0]));
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    setInputFile(e.dataTransfer?.files?.[0]);
  });

  $('outputType').addEventListener('change', (e) => {
    $('expireField').classList.toggle('hidden', e.target.value !== 'tmpfiles');
  });

  $('resizeMode').addEventListener('change', (e) => {
    $('resizePercentPane').classList.toggle('hidden', e.target.value !== 'percent');
    $('resizePixelPane').classList.toggle('hidden', e.target.value !== 'pixels');
  });

  $('mode').addEventListener('change', (e) => {
    if (e.target.value === 'manual') {
      $('showAdvanced').checked = true;
      $('advancedPane').classList.remove('hidden');
    }
  });

  $('showAdvanced').addEventListener('change', (e) => {
    $('advancedPane').classList.toggle('hidden', !e.target.checked);
  });

  $('refreshChallenge').addEventListener('click', loadChallenge);

  function optionalInt(id) {
    const val = $(id).value.trim();
    return val === '' ? undefined : Number(val);
  }

  function buildPayload() {
    const payload = {
      output: $('outputType').value,
      format: $('format').value,
      mode: $('mode').value,
      challenge: {
        token: challengeToken,
        answer: $('challengeAnswer').value.trim(),
        honeypot: $('honeypot').value,
      },
    };

    if (activeInputTab === 'file') {
      if (!fileBase64) throw new Error('Please choose an image file first.');
      payload.base64 = fileBase64;
    } else {
      const urlVal = $('imageUrl').value.trim();
      if (!urlVal) throw new Error('Please enter an image URL.');
      payload.url = urlVal;
    }

    if (payload.output === 'tmpfiles') {
      const exp = optionalInt('expireSeconds');
      if (exp !== undefined) payload.expireSeconds = exp;
    }

    const rMode = $('resizeMode').value;
    if (rMode === 'percent') {
      payload.resize = { scalePercent: Number($('scalePercent').value) };
    } else if (rMode === 'pixels') {
      const w = optionalInt('width');
      const h = optionalInt('height');
      if (w !== undefined || h !== undefined) {
        payload.resize = {
          ...(w !== undefined ? { width: w } : {}),
          ...(h !== undefined ? { height: h } : {}),
          fit: $('fit').value,
          withoutEnlargement: $('withoutEnlargement').checked,
        };
      }
    }

    const options = {
      stripMetadata: $('stripMetadata').checked,
      autoOrient: $('autoOrient').checked,
    };

    const targetSizeKb = optionalInt('targetSizeKb');
    if (targetSizeKb !== undefined) options.targetSizeKb = targetSizeKb;

    if ($('showAdvanced').checked) {
      const q = optionalInt('quality');
      const eff = optionalInt('effort');
      const aq = optionalInt('alphaQuality');
      const cl = optionalInt('compressionLevel');
      const cols = optionalInt('colours');
      if (q !== undefined) options.quality = q;
      if (eff !== undefined) options.effort = eff;
      if (aq !== undefined) options.alphaQuality = aq;
      if (cl !== undefined) options.compressionLevel = cl;
      if (cols !== undefined) options.colours = cols;
      if ($('chromaSubsampling').value) options.chromaSubsampling = $('chromaSubsampling').value;
      if ($('webpPreset').value) options.webpPreset = $('webpPreset').value;
      if ($('tiffCompression').value) options.tiffCompression = $('tiffCompression').value;
      if ($('background').value.trim()) options.background = $('background').value.trim();
      if ($('lossless').checked) options.lossless = true;
      if ($('nearLossless').checked) options.nearLossless = true;
      options.mozjpeg = $('mozjpeg').checked;
      options.progressive = $('progressive').checked;
      options.palette = $('palette').checked;
      options.smartSubsample = $('smartSubsample').checked;
    }

    payload.options = options;
    return payload;
  }

  function renderResult(data) {
    lastResult = data;
    const { input, output, applied } = data;
    $('inputStats').textContent = `${input.format.toUpperCase()} · ${input.width}×${input.height} · ${formatBytes(input.bytes)}`;
    $('outputStats').textContent = `${output.format.toUpperCase()} · ${output.width}×${output.height} · ${formatBytes(output.bytes)} (${output.savingsPercent >= 0 ? `-${output.savingsPercent}%` : `+${Math.abs(output.savingsPercent)}%`})`;

    const previewBox = $('previewBox');
    let previewImg = $('previewImg');
    const placeholder = $('previewPlaceholder');
    const canPreview = output.format !== 'tiff';

    if (canPreview && (output.type === 'base64' || output.type === 'tmpfiles')) {
      if (!previewImg) {
        previewImg = document.createElement('img');
        previewImg.id = 'previewImg';
        previewImg.alt = 'Processed preview';
        previewBox.appendChild(previewImg);
      }
      previewImg.src =
        output.type === 'base64'
          ? `data:${output.mimeType};base64,${output.base64}`
          : output.directUrl;
      previewImg.classList.remove('hidden');
      placeholder.classList.add('hidden');
    } else {
      if (previewImg) previewImg.remove();
      placeholder.textContent = `Processed ${output.format.toUpperCase()} ready (browser preview unavailable for TIFF).`;
      placeholder.classList.remove('hidden');
    }

    $('downloadBtn').classList.toggle('hidden', output.type !== 'base64');
    $('copyBase64Btn').classList.toggle('hidden', output.type !== 'base64');
    $('copyDataUriBtn').classList.toggle('hidden', output.type !== 'base64');
    $('openTmpUrlBtn').classList.toggle('hidden', output.type !== 'tmpfiles');
    $('copyTmpDirectBtn').classList.toggle('hidden', output.type !== 'tmpfiles');

    if (output.type === 'tmpfiles') {
      $('openTmpUrlBtn').href = output.url;
    }

    $('pipelineMetaBox').classList.remove('hidden');
    $('pipelineMetaText').textContent = `Pipeline: ${applied.pipeline.join(' → ')}${applied.sizeGuardTriggered ? ' · No-Bloat Guard active' : ''}`;
    showStatus('ok', 'Image processed successfully.');
  }

  $('processForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    let payload;
    try {
      payload = buildPayload();
    } catch (err) {
      showStatus('err', err.message);
      return;
    }

    const btn = $('submitBtn');
    btn.disabled = true;
    btn.textContent = 'Processing...';
    try {
      const res = await fetch('/api/demo/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        showStatus('err', json?.error?.message || `Request failed (${res.status})`);
      } else {
        renderResult(json);
      }
    } catch {
      showStatus('err', 'Network error while processing image.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Process Image';
      loadChallenge();
    }
  });

  $('downloadBtn').addEventListener('click', () => {
    if (!lastResult || lastResult.output.type !== 'base64') return;
    const link = document.createElement('a');
    link.href = `data:${lastResult.output.mimeType};base64,${lastResult.output.base64}`;
    link.download = `processed.${lastResult.output.format}`;
    link.click();
  });

  $('copyBase64Btn').addEventListener('click', () => {
    if (lastResult?.output?.base64) navigator.clipboard.writeText(lastResult.output.base64);
  });

  $('copyDataUriBtn').addEventListener('click', () => {
    if (lastResult?.output?.base64) {
      navigator.clipboard.writeText(
        `data:${lastResult.output.mimeType};base64,${lastResult.output.base64}`,
      );
    }
  });

  $('copyTmpDirectBtn').addEventListener('click', () => {
    if (lastResult?.output?.directUrl) navigator.clipboard.writeText(lastResult.output.directUrl);
  });

  loadChallenge();
})();
