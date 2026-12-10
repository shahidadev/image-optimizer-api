(() => {
  const $ = (id) => document.getElementById(id);

  let activeInputTab = 'file';
  let fileBase64 = '';
  let fileMime = '';
  let challengeToken = '';
  let imgbbServerConfigured = true;
  let lastResult = null;

  const tabBtns = document.querySelectorAll('[data-input-tab]');
  const filePane = $('fileInputPane');
  const urlPane = $('urlInputPane');
  const dropzone = $('dropzone');
  const filePicker = $('filePicker');
  const dropLabel = $('dropLabel');
  const fileMeta = $('fileMeta');
  const vercelWarn = $('vercelPayloadWarn');

  const modeSelect = $('mode');
  const formatSelect = $('format');
  const icoOptionsBox = $('icoOptionsBox');
  const icoSizesInput = $('icoSizes');
  const imageNameInput = $('imageName');
  const manualSection = $('manualSection');
  const qualityInput = $('quality');
  const qualityRange = $('qualityRange');
  const qualityBadge = $('qualityBadge');
  const qualityAutoBtn = $('qualityAutoBtn');
  const targetSizeKbInput = $('targetSizeKb');
  const outputType = $('outputType');
  const base64Panel = $('base64Panel');
  const imgbbPanel = $('imgbbPanel');
  const imgbbKeyNotice = $('imgbbKeyNotice');
  const imgbbApiKey = $('imgbbApiKey');
  const imgbbNeverExpire = $('imgbbNeverExpire');
  const imgbbExpiration = $('imgbbExpiration');
  const webhookPanel = $('webhookPanel');
  const webhookPayloadFormat = $('webhookPayloadFormat');
  const webhookMethod = $('webhookMethod');
  const webhookFileFieldWrap = $('webhookFileFieldWrap');
  const webhookExtraFieldsWrap = $('webhookExtraFieldsWrap');

  const challengeImg = $('challengeImg');
  const challengeAnswer = $('challengeAnswer');
  const refreshChallengeBtn = $('refreshChallenge');
  const honeypot = $('honeypot');
  const errorBanner = $('errorBanner');
  const submitBtn = $('submitBtn');

  const resultEmpty = $('resultEmpty');
  const resultReady = $('resultReady');
  const statsGrid = $('statsGrid');
  const previewBox = $('previewBox');
  const downloadBtn = $('downloadBtn');
  const copyBase64Btn = $('copyBase64Btn');
  const copyDataUriBtn = $('copyDataUriBtn');
  const openImgbbDirectBtn = $('openImgbbDirectBtn');
  const openImgbbDisplayBtn = $('openImgbbDisplayBtn');
  const openImgbbViewerBtn = $('openImgbbViewerBtn');
  const copyImgbbUrlBtn = $('copyImgbbUrlBtn');
  const copyImgbbDeleteBtn = $('copyImgbbDeleteBtn');
  const responseJsonPanel = $('responseJsonPanel');
  const responseJsonTitle = $('responseJsonTitle');
  const copyJsonBtn = $('copyJsonBtn');
  const responseJsonPre = $('responseJsonPre');
  const appliedSummary = $('appliedSummary');

  function showError(msg) {
    errorBanner.textContent = msg;
    errorBanner.classList.remove('hidden');
  }

  function clearError() {
    errorBanner.textContent = '';
    errorBanner.classList.add('hidden');
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function syncConditionalPanels() {
    icoOptionsBox.classList.toggle('hidden', formatSelect.value !== 'ico');
    manualSection.classList.toggle('hidden', modeSelect.value !== 'manual');
    const out = outputType.value;
    base64Panel.classList.toggle('hidden', out !== 'base64');
    imgbbPanel.classList.toggle('hidden', out !== 'imgbb');
    webhookPanel.classList.toggle('hidden', out !== 'webhook');
    imgbbExpiration.disabled = imgbbNeverExpire.checked;
    imgbbKeyNotice.classList.toggle(
      'hidden',
      !(out === 'imgbb' && !imgbbServerConfigured && !imgbbApiKey.value.trim()),
    );

    const pf = webhookPayloadFormat.value;
    webhookFileFieldWrap.classList.toggle('hidden', pf !== 'multipart');
    webhookExtraFieldsWrap.classList.toggle('hidden', pf === 'binary');
  }

  async function loadChallenge() {
    try {
      const res = await fetch('/api/demo/challenge', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data?.svgDataUri) throw new Error('Failed to load challenge');
      challengeToken = data.token;
      if (typeof data.imgbbServerConfigured === 'boolean') {
        imgbbServerConfigured = data.imgbbServerConfigured;
      }
      challengeImg.src = data.svgDataUri;
      challengeAnswer.value = '';
      syncConditionalPanels();
    } catch {
      showError('Could not load human verification puzzle. Click New Puzzle to retry.');
    }
  }

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      activeInputTab = btn.dataset.inputTab;
      tabBtns.forEach((b) => b.classList.toggle('active', b === btn));
      filePane.classList.toggle('hidden', activeInputTab !== 'file');
      urlPane.classList.toggle('hidden', activeInputTab !== 'url');
      clearError();
    });
  });

  function syncQualityDisplay() {
    const raw = qualityInput.value.trim();
    if (!raw) {
      qualityRange.value = '80';
      qualityBadge.textContent = targetSizeKbInput.value.trim() ? 'Auto (KB target)' : 'Auto';
      return;
    }
    const val = Math.min(100, Math.max(1, Math.round(Number(raw))));
    if (Number.isFinite(val)) {
      qualityRange.value = String(val);
      qualityBadge.textContent = targetSizeKbInput.value.trim() ? `${val}% max ceiling` : `${val}%`;
    }
  }

  modeSelect.addEventListener('change', syncConditionalPanels);
  formatSelect.addEventListener('change', syncConditionalPanels);
  outputType.addEventListener('change', syncConditionalPanels);
  imgbbNeverExpire.addEventListener('change', syncConditionalPanels);
  imgbbApiKey.addEventListener('input', syncConditionalPanels);
  qualityRange.addEventListener('input', () => {
    qualityInput.value = qualityRange.value;
    syncQualityDisplay();
  });
  qualityInput.addEventListener('input', syncQualityDisplay);
  targetSizeKbInput.addEventListener('input', syncQualityDisplay);
  qualityAutoBtn.addEventListener('click', () => {
    qualityInput.value = '';
    syncQualityDisplay();
  });
  webhookPayloadFormat.addEventListener('change', () => {
    webhookMethod.value = webhookPayloadFormat.value === 'binary' ? 'PUT' : 'POST';
    syncConditionalPanels();
  });

  function setInputFile(file) {
    if (!file) return;
    clearError();
    fileBase64 = '';
    fileMime = '';
    dropLabel.textContent = `Selected: ${file.name} (reading...)`;
    fileMeta.textContent = `${formatBytes(file.size)} | ${file.type || 'unknown mime'}`;
    vercelWarn.classList.toggle('hidden', file.size <= 3.1 * 1024 * 1024);

    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      fileBase64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
      fileMime = file.type || '';
      dropLabel.textContent = `Selected: ${file.name}`;
    };
    reader.onerror = () => {
      fileBase64 = '';
      showError('Failed to read selected file.');
    };
    reader.readAsDataURL(file);
  }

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
    if (e.dataTransfer?.files?.[0]) {
      setInputFile(e.dataTransfer.files[0]);
    }
  });

  function numOrUndefined(id) {
    const v = $(id).value.trim();
    if (!v) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }

  function parseIcoSizes(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0 || parts.length > 6) {
      throw new Error('ICO sizes must contain between 1 and 6 comma-separated integers (e.g. 16,32,48).');
    }
    const sizes = parts.map((p) => {
      const n = Number(p);
      if (!Number.isInteger(n) || n < 1 || n > 256) {
        throw new Error(`Invalid ICO size "${p}". Each size must be an integer between 1 and 256.`);
      }
      return n;
    });
    return sizes;
  }

  function parseJsonStringMap(raw, fieldLabel) {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${fieldLabel} must be valid JSON (example: {"Key": "Value"}).`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${fieldLabel} must be a flat JSON object of key/value strings.`);
    }
    const result = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v !== 'string') {
        throw new Error(`${fieldLabel}["${k}"] must be a string value.`);
      }
      result[k] = v;
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }

  function buildPayload() {
    const payload = {
      format: formatSelect.value,
      mode: modeSelect.value,
      output: outputType.value,
      includeDataUri: outputType.value === 'base64' ? $('includeDataUri').checked : false,
      challenge: {
        token: challengeToken,
        answer: challengeAnswer.value.trim(),
        honeypot: honeypot.value,
      },
    };

    const customName = imageNameInput.value.trim();
    if (customName) {
      payload.name = customName;
    }

    if (activeInputTab === 'file') {
      if (!fileBase64) throw new Error('Please choose an image file to upload.');
      payload.base64 = fileMime ? `data:${fileMime};base64,${fileBase64}` : fileBase64;
    } else {
      const u = $('imageUrl').value.trim();
      if (!u) throw new Error('Please enter a direct image URL.');
      payload.url = u;
    }

    const parsedIcoSizes =
      formatSelect.value === 'ico' ? parseIcoSizes(icoSizesInput.value) : undefined;

    if (outputType.value === 'imgbb') {
      const imgbb = {};
      const key = imgbbApiKey.value.trim();
      if (!imgbbServerConfigured && !key) {
        throw new Error('Server imgBB key is not configured. Please enter your own imgBB API key.');
      }
      const exp = numOrUndefined('imgbbExpiration');
      if (key) imgbb.apiKey = key;
      if (imgbbNeverExpire.checked) {
        imgbb.expiration = 0;
      } else if (exp !== undefined) {
        imgbb.expiration = Math.round(exp);
      }
      if (Object.keys(imgbb).length > 0) {
        payload.imgbb = imgbb;
      }
    } else if (outputType.value === 'webhook') {
      const targetUrl = $('webhookUrl').value.trim();
      if (!targetUrl) throw new Error('Target Endpoint URL is required when Output Delivery is Webhook.');
      const pf = webhookPayloadFormat.value;
      const webhook = {
        url: targetUrl,
        method: webhookMethod.value,
        payloadFormat: pf,
      };
      if (pf === 'multipart') {
        const fn = $('webhookFileFieldName').value.trim();
        if (fn) webhook.fileFieldName = fn;
      }
      const cookie = $('webhookCookie').value.trim();
      if (cookie) webhook.cookie = cookie;
      const timeoutMs = numOrUndefined('webhookTimeoutMs');
      if (timeoutMs !== undefined) webhook.timeoutMs = Math.round(timeoutMs);
      const headers = parseJsonStringMap($('webhookHeaders').value, 'Custom Headers JSON');
      if (headers) webhook.headers = headers;
      if (pf !== 'binary') {
        const extraFields = parseJsonStringMap($('webhookExtraFields').value, 'Extra Fields JSON');
        if (extraFields) webhook.extraFields = extraFields;
      }
      payload.webhook = webhook;
    }

    let hasResize = false;
    const resize = {};
    const sp = numOrUndefined('scalePercent');
    const w = numOrUndefined('width');
    const h = numOrUndefined('height');
    if (sp !== undefined) resize.scalePercent = sp;
    if (w !== undefined) resize.width = Math.round(w);
    if (h !== undefined) resize.height = Math.round(h);
    if (sp !== undefined || w !== undefined || h !== undefined) {
      hasResize = true;
      resize.fit = $('fit').value;
      resize.withoutEnlargement = $('withoutEnlargement').checked;
      payload.resize = resize;
    }

    const options = {};
    if (parsedIcoSizes) {
      options.icoSizes = parsedIcoSizes;
    }
    const q = numOrUndefined('quality');
    if (q !== undefined) {
      const qInt = Math.round(q);
      if (qInt < 1 || qInt > 100) {
        throw new Error('Quality percentage must be between 1 and 100.');
      }
      options.quality = qInt;
    }
    if ($('targetSizeKb').value.trim()) {
      options.targetSizeKb = Number($('targetSizeKb').value);
    }

    if (payload.mode === 'manual') {
      if ($('effort').value.trim()) options.effort = Math.round(Number($('effort').value));
      if ($('chromaSubsampling').value) options.chromaSubsampling = $('chromaSubsampling').value;
      if ($('compressionLevel').value.trim()) {
        options.compressionLevel = Math.round(Number($('compressionLevel').value));
      }
      if ($('tiffCompression').value) options.tiffCompression = $('tiffCompression').value;
      if ($('background').value.trim()) options.background = $('background').value.trim();
      if ($('lossless').checked) options.lossless = true;
      if ($('nearLossless').checked) options.nearLossless = true;
      if ($('palette').checked) options.palette = true;
      options.mozjpeg = $('mozjpeg').checked;
      options.progressive = $('progressive').checked;
      options.stripMetadata = $('stripMetadata').checked;
      options.autoOrient = $('autoOrient').checked;
    }

    if (parsedIcoSizes && hasResize) {
      throw new Error('ICO multi-sizes cannot be combined with Resize width, height, or scalePercent.');
    }

    if (Object.keys(options).length > 0) {
      payload.options = options;
    }

    return payload;
  }

  function renderPreviewNotice(msg) {
    previewBox.innerHTML = '';
    const span = document.createElement('span');
    span.className = 'muted';
    span.textContent = msg;
    previewBox.appendChild(span);
  }

  function renderPreviewImage(src, altText, fallbackMsg) {
    previewBox.innerHTML = '';
    const img = document.createElement('img');
    img.src = src;
    img.alt = altText;
    img.onerror = () => renderPreviewNotice(fallbackMsg);
    previewBox.appendChild(img);
  }

  function resetActionControls() {
    [
      downloadBtn,
      copyBase64Btn,
      copyDataUriBtn,
      openImgbbDirectBtn,
      openImgbbDisplayBtn,
      openImgbbViewerBtn,
      copyImgbbUrlBtn,
      copyImgbbDeleteBtn,
    ].forEach((el) => el.classList.add('hidden'));
    responseJsonPanel.classList.add('hidden');
    responseJsonPre.textContent = '';
  }

  function renderResult(data) {
    lastResult = data;
    resultEmpty.classList.add('hidden');
    resultReady.classList.remove('hidden');

    const { input, output, applied } = data;
    const savings = output.savingsPercent;
    const savingsLabel = savings >= 0 ? `-${savings}%` : `+${Math.abs(savings)}%`;

    statsGrid.innerHTML = `
      <div class="stat-card"><div class="title">Output Format</div><div class="val">${output.format.toUpperCase()} (${output.mimeType})</div></div>
      <div class="stat-card"><div class="title">Size Change</div><div class="val">${formatBytes(input.bytes)} &rarr; ${formatBytes(output.bytes)} (${savingsLabel})</div></div>
      <div class="stat-card"><div class="title">Dimensions &amp; Alpha</div><div class="val">${output.width}x${output.height} | alpha: ${output.hasAlpha ? 'yes' : 'no'}</div></div>
      <div class="stat-card"><div class="title">Output Filename</div><div class="val">${output.filename}</div></div>
    `;

    resetActionControls();

    const browserPreviewable = output.format !== 'tiff' && output.format !== 'jxl';

    if (output.type === 'base64') {
      downloadBtn.classList.remove('hidden');
      copyBase64Btn.classList.remove('hidden');
      copyDataUriBtn.classList.remove('hidden');

      if (browserPreviewable) {
        const uri = output.dataUri || `data:${output.mimeType};base64,${output.base64}`;
        renderPreviewImage(
          uri,
          `Processed image ${output.filename}`,
          `Browser could not render .${output.format} preview directly. Use Download Image below.`,
        );
      } else {
        renderPreviewNotice(
          `Preview unavailable in this browser for .${output.format} (${output.filename}). Click Download Image below to inspect locally.`,
        );
      }
    } else if (output.type === 'imgbb') {
      if (output.url) {
        openImgbbDirectBtn.href = output.url;
        openImgbbDirectBtn.classList.remove('hidden');
        copyImgbbUrlBtn.classList.remove('hidden');
      }
      if (output.displayUrl) {
        openImgbbDisplayBtn.href = output.displayUrl;
        openImgbbDisplayBtn.classList.remove('hidden');
      }
      if (output.viewerUrl) {
        openImgbbViewerBtn.href = output.viewerUrl;
        openImgbbViewerBtn.classList.remove('hidden');
      }
      if (output.deleteUrl) {
        copyImgbbDeleteBtn.classList.remove('hidden');
      }

      const previewSrc = output.displayUrl || output.url;
      if (previewSrc && browserPreviewable) {
        renderPreviewImage(
          previewSrc,
          `imgBB hosted ${output.filename}`,
          `Uploaded to imgBB (${output.filename}). Preview blocked or unsupported by browser — use links or JSON below.`,
        );
      } else {
        renderPreviewNotice(
          `Uploaded ${output.filename} to imgBB (${formatBytes(output.bytes)}). Inspect URLs and full official JSON below.`,
        );
      }

      responseJsonTitle.textContent = 'Official imgBB JSON Response';
      responseJsonPre.textContent = JSON.stringify(output.imgbb, null, 2);
      responseJsonPanel.classList.remove('hidden');
    } else if (output.type === 'webhook') {
      const wh = output.webhook;
      renderPreviewNotice(
        `Delivered ${output.filename} (${formatBytes(output.bytes)}) via ${wh.method} (${wh.payloadFormat}) to ${wh.url} -> HTTP ${wh.status}`,
      );
      responseJsonTitle.textContent = `Custom Endpoint Response (HTTP ${wh.status})`;
      responseJsonPre.textContent = JSON.stringify(wh, null, 2);
      responseJsonPanel.classList.remove('hidden');
    }

    const appliedQuality =
      applied.params && typeof applied.params.quality === 'number'
        ? ` | quality: ${applied.params.quality}%`
        : '';
    const targetStatus =
      applied.targetSizeReached !== undefined
        ? ` | target KB: ${applied.targetSizeReached ? 'reached' : 'best-effort'}`
        : '';
    appliedSummary.textContent = `Pipeline: ${applied.mode} | steps: ${applied.pipeline.join(' -> ')}${appliedQuality}${targetStatus}${applied.sizeGuardTriggered ? ' | size-guard active' : ''}`;
  }

  $('processForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearError();

    let payload;
    try {
      payload = buildPayload();
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Invalid options');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Processing...';
    try {
      const res = await fetch('/api/demo/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const rawText = await res.text();
      let data = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }

      if (!res.ok || !data?.ok) {
        const msg =
          data?.error?.message ||
          `Request failed (HTTP ${res.status})${rawText ? `: ${rawText.slice(0, 160)}` : ''}`;
        showError(msg);
        await loadChallenge();
        return;
      }
      renderResult(data);
      await loadChallenge();
    } catch {
      showError('Network error while contacting server.');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Process Image';
    }
  });

  refreshChallengeBtn.addEventListener('click', loadChallenge);

  downloadBtn.addEventListener('click', () => {
    if (!lastResult || lastResult.output.type !== 'base64') return;
    const out = lastResult.output;
    const bin = atob(out.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: out.mimeType });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = out.filename || `processed.${out.format}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  async function copyText(text, btn, defaultLabel) {
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = defaultLabel;
      }, 1500);
    } catch {
      showError('Clipboard write failed. Please copy the text manually.');
    }
  }

  copyBase64Btn.addEventListener('click', () => {
    if (lastResult?.output?.base64) {
      copyText(lastResult.output.base64, copyBase64Btn, 'Copy Base64');
    }
  });

  copyDataUriBtn.addEventListener('click', () => {
    if (!lastResult?.output?.base64) return;
    const out = lastResult.output;
    const uri = out.dataUri || `data:${out.mimeType};base64,${out.base64}`;
    copyText(uri, copyDataUriBtn, 'Copy Data URI');
  });

  copyImgbbUrlBtn.addEventListener('click', () => {
    if (lastResult?.output?.url) {
      copyText(lastResult.output.url, copyImgbbUrlBtn, 'Copy Direct URL');
    }
  });

  copyImgbbDeleteBtn.addEventListener('click', () => {
    if (lastResult?.output?.deleteUrl) {
      copyText(lastResult.output.deleteUrl, copyImgbbDeleteBtn, 'Copy Delete URL');
    }
  });

  copyJsonBtn.addEventListener('click', () => {
    if (responseJsonPre.textContent) {
      copyText(responseJsonPre.textContent, copyJsonBtn, 'Copy JSON');
    }
  });

  syncQualityDisplay();
  syncConditionalPanels();
  loadChallenge();
})();
