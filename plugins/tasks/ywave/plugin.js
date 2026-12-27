export const meta = {
  apiVersion: 1,
  key: "ywave",
  name: "影界视频",
  icon: "text:影",
  description: { en: "Yingjie video generation with Infinite Canvas uploads", zh: "影界视频生成与无限画布文件上传" },
  version: "1.0.4",
  author: { name: "影界" },
  baseUrl: "https://yw.ljvideo.cn/api/compat/v1",
  allowedHosts: ["yw.ljvideo.cn"],
  models: ["ywave-video"],
  fetchMode: "per_task",
  usageSchema: {
    seconds: {
      type: "number",
      unit: "second",
      description: { en: "Video generation unit price", zh: "视频生成单价" },
    },
  },
  protocols: ["openai_video"],
  relay: [{ incoming_path: "/v1/models", upstream_path: "/models", converter: "plugin" }],
};

const FILE_FIELDS = new Set(["input_reference", "image", "image[]", "images", "first_frame", "last_frame", "video[]", "audio[]"]);
const JSON_FIELDS = new Set(["model", "prompt", "seconds", "size", "image", "duration", "width", "height", "n", "response_format", "user", "metadata"]);
const MULTIPART_FIELDS = new Set(["model", "prompt", "input_reference", "image", "image[]", "images", "first_frame", "last_frame", "video[]", "audio[]", "mode", "resolution", "resolution.name", "resolution_name", "ratio", "generate_audio", "watermark", "metadata", "seconds", "size", "duration", "width", "height", "n"]);
const METADATA_FIELDS = new Set(["variant", "resolution", "aspect_ratio", "ratio", "omni_reference_task_type", "content"]);
const CONTENT_FIELDS = new Set(["type", "text", "image_url", "video_url", "audio_url", "role"]);
const VIDEO_CATEGORIES = new Set(["VIDEO_I2V", "VIDEO_R2V"]);
const IMAGE_ALIASES = new Set(["image", "image[]", "images"]);
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const CANVAS_FILE_FIELDS = { "input_reference[]": "image[]", first_frame_url: "first_frame", last_frame_url: "last_frame", "video_reference[]": "video[]", "audio_reference[]": "audio[]" };
const CANVAS_URL_FIELDS = { "input_reference[]": ["image_url", "reference_image"], "video_reference[]": ["video_url", "reference_video"], "audio_reference[]": ["audio_url", "reference_audio"] };
const MODEL_CATALOG_URL = "https://yw.ljvideo.cn/api/model-catalog";
const BILLING_LABELS = { SECOND: "按秒", CALL: "按次", TOKEN: "按 token" };

function apiUrl(ctx, path) {
  return ctx.baseUrl.replace(/\/+$/, "") + path;
}

function modelFor(ctx) {
  return ctx.upstreamModel || ctx.model;
}

function modelSpecs(catalog) {
  const specs = [];
  for (const model of catalog) {
    if (!VIDEO_CATEGORIES.has(model.category) || model.status !== "ACTIVE" || model.externalEnabled === false || !model.code || !model.displayName) continue;
    for (const variant of model.variants || []) {
      if (!variant.code) continue;
      const resolutions = new Set();
      for (const combination of variant.parameterCombinations || []) {
        for (const field of combination.fields || []) {
          if (field.key === "resolution") for (const option of field.options || []) if (option.value) resolutions.add(String(option.value));
        }
      }
      if (!resolutions.size) {
        for (const field of variant.canvasFields || []) {
          if (field.key === "resolution") for (const option of field.options || []) if (option.value) resolutions.add(String(option.value));
        }
      }
      if (!resolutions.size) resolutions.add("");
      for (const resolution of resolutions) {
        const parts = [String(model.displayName)];
        if (variant.displayName && String(variant.displayName).toLowerCase() !== resolution.toLowerCase()) parts.push(String(variant.displayName));
        parts.push(resolution ? resolution.toUpperCase() : "默认规格");
        parts.push(BILLING_LABELS[variant.billingUnit] || (variant.billingUnit ? String(variant.billingUnit) : "计费方式未知"));
        specs.push({
          label: parts.join(" · "),
          code: String(model.code),
          variant: String(variant.code),
          resolution: resolution,
          combinations: Array.isArray(variant.parameterCombinations) && variant.parameterCombinations.length ?
            variant.parameterCombinations : [{ fields: variant.canvasFields || [] }],
        });
      }
    }
  }
  const unique = new Map();
  for (const spec of specs) unique.set([spec.code, spec.variant, spec.resolution].join("\u0000"), spec);
  const result = Array.from(unique.values());
  const counts = new Map();
  for (const spec of result) counts.set(spec.label.toLowerCase(), (counts.get(spec.label.toLowerCase()) || 0) + 1);
  for (const spec of result) if (counts.get(spec.label.toLowerCase()) > 1) spec.label += " · " + spec.code + " · " + spec.variant;
  return result;
}

function readModelCatalog() {
  const response = utils.fetch({ url: MODEL_CATALOG_URL });
  if (response.status < 200 || response.status >= 300 || !response.body || !Array.isArray(response.body.data))
    throw new Error("影界模型目录读取失败");
  return response.body.data;
}

function friendlyModel(ctx, request) {
  const name = String(ctx.model || request.model || valuesFor(request.fields || {}, "model")[0] || "");
  if (name.split(" · ").length < 3) return null;
  const spec = modelSpecs(readModelCatalog()).find(item => item.label.toLowerCase() === name.toLowerCase());
  if (!spec) throw new Error("影界模型规格已不可用，请重新获取模型");
  return spec;
}

function withVideoSpec(metadata, spec) {
  let result = metadata || {};
  if (typeof result === "string") {
    try { result = JSON.parse(result); } catch (_) { throw new Error("metadata must be a JSON object"); }
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("metadata must be a JSON object");
  if (result.variant && String(result.variant) !== spec.variant) throw new Error("metadata.variant conflicts with the selected model");
  if (result.resolution && spec.resolution && String(result.resolution).toLowerCase() !== spec.resolution.toLowerCase())
    throw new Error("metadata.resolution conflicts with the selected model");
  result = Object.assign({}, result, { variant: spec.variant });
  if (spec.resolution) result.resolution = spec.resolution;
  return result;
}

function valuesFor(fields, name) {
  const values = fields[name];
  if (values === undefined) return [];
  return Array.isArray(values) ? values : [values];
}

function firstValue(fields, name) {
  const values = valuesFor(fields, name);
  if (values.length > 1) throw new Error(name + " must be provided once");
  return values[0];
}

function supportedFields(source, allowed, ignoreCanvasPreset = false) {
  const result = {};
  for (const name of Object.keys(source || {})) {
    if (ignoreCanvasPreset && name === "preset") continue;
    if (!allowed.has(name)) throw new Error("unsupported video field: " + name);
    result[name] = source[name];
  }
  return result;
}

function appendMetadataContent(fields, item) {
  let metadata = firstValue(fields, "metadata");
  if (typeof metadata === "string") {
    try { metadata = JSON.parse(metadata); } catch (_) { throw new Error("metadata must be valid JSON"); }
  }
  if (metadata === undefined) metadata = {};
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error("metadata must be a JSON object");
  if (metadata.content !== undefined && !Array.isArray(metadata.content)) throw new Error("metadata.content must be an array");
  metadata = Object.assign({}, metadata, { content: [...(metadata.content || []), item] });
  fields.metadata = [JSON.stringify(metadata)];
}

function normalizeCanvasMultipart(fields, files) {
  const normalized = {};
  for (const name of Object.keys(fields || {})) {
    const values = valuesFor(fields, name);
    if (name === "preset") continue;
    if (name === "first_frame_url" || name === "last_frame_url") {
      if (values.length > 1) throw new Error(name + " must be provided once");
      if (values[0] !== undefined) appendMetadataContent(normalized, {
        type: "image_url", role: name === "first_frame_url" ? "first_frame" : "last_frame", image_url: { url: values[0] },
      });
      continue;
    }
    if (CANVAS_URL_FIELDS[name]) {
      const [type, role] = CANVAS_URL_FIELDS[name];
      for (const url of values) appendMetadataContent(normalized, { type, role, [type]: { url: url } });
      continue;
    }
    let target = ({ video_generate_audio: "generate_audio", video_watermark: "watermark" })[name] || name;
    let mapped = values;
    if (name === "video_generate_audio") {
      if (values.length > 1) throw new Error("video_generate_audio must be provided once");
      if (values[0] === false || values[0] === "false") continue;
      mapped = [values[0] === true || values[0] === "true" ? true : values[0]];
    }
    if (name === "video_watermark") {
      if (values.length > 1) throw new Error("video_watermark must be provided once");
      if (values[0] === false || values[0] === "false") continue;
      throw new Error("watermark must be false");
    }
    if (name === "size" && values.length === 1 && typeof values[0] === "string" && /^([1-9][0-9]?):([1-9][0-9]?)$/.test(values[0])) {
      target = "ratio";
    }
    if (CANVAS_FILE_FIELDS[name]) target = CANVAS_FILE_FIELDS[name];
    if (!MULTIPART_FIELDS.has(target)) throw new Error("unsupported video field: " + name);
    normalized[target] = (normalized[target] || []).concat(mapped);
  }
  const normalizedFiles = (files || []).map(file => ({ ...file, field: CANVAS_FILE_FIELDS[file.field] || file.field }));
  for (const file of normalizedFiles) if (!FILE_FIELDS.has(file.field)) throw new Error("unsupported video file field: " + file.field);
  return { fields: normalized, files: normalizedFiles };
}

function normalizeCanvasJson(request) {
  const normalized = supportedFields(request, JSON_FIELDS, true);
  if (typeof normalized.size === "string" && /^([1-9][0-9]?):([1-9][0-9]?)$/.test(normalized.size)) {
    const metadata = normalizedMetadata(normalized.metadata) || {};
    if (metadata.aspect_ratio && String(metadata.aspect_ratio).toLowerCase() !== normalized.size.toLowerCase())
      throw new Error("size conflicts with metadata.aspect_ratio");
    normalized.metadata = Object.assign({}, metadata, { aspect_ratio: normalized.size });
    delete normalized.size;
  }
  return normalized;
}

function normalizedMetadata(value) {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch (_) { throw new Error("metadata must be valid JSON"); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("metadata must be a JSON object");
  const result = supportedFields(value, METADATA_FIELDS);
  if (result.content !== undefined) {
    if (!Array.isArray(result.content)) throw new Error("metadata.content must be an array");
    result.content = result.content.map(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("metadata.content items must be objects");
      const content = supportedFields(item, CONTENT_FIELDS);
      for (const name of ["image_url", "video_url", "audio_url"]) {
        if (content[name] !== undefined) {
          if (!content[name] || typeof content[name] !== "object" || Array.isArray(content[name])) throw new Error(name + " must be an object");
          content[name] = supportedFields(content[name], new Set(["url"]));
        }
      }
      return content;
    });
  }
  return result;
}

function isPrivateHost(host) {
  const value = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (value === "localhost" || value.endsWith(".localhost") || value.endsWith(".local")) return true;
  const octets = value.split(".").map(Number);
  if (octets.length === 4 && octets.every(part => Number.isInteger(part) && part >= 0 && part <= 255)) {
    return octets[0] === 0 || octets[0] === 10 || octets[0] === 127 ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168);
  }
  if (!value.includes(":")) return !value.includes(".");
  return value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd") || /^fe[89ab][0-9a-f]:/i.test(value);
}

function validateMediaUrl(value, field, allowImageData = false) {
  if (typeof value !== "string" || !value.trim()) throw new Error(field + " must be a URL");
  const url = value.trim();
  if (allowImageData && /^data:image\/(?:png|jpe?g|webp);base64,/i.test(url)) {
    const encoded = url.slice(url.indexOf(",") + 1).replace(/\s/g, "");
    const bytes = Math.floor(encoded.length * 3 / 4) - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || bytes > 5 * 1024 * 1024)
      throw new Error(field + " image data must be valid base64 up to 5 MiB");
    return;
  }
  if (url.length > 2048) throw new Error(field + " URL must be at most 2048 characters");
  const match = /^https:\/\/([^/?#]+)(?:[/?#]|$)/i.exec(url);
  if (!match || match[1].includes("@")) throw new Error(field + " must use a public HTTPS URL");
  const authority = match[1];
  const host = authority.startsWith("[") ? authority.slice(1, authority.indexOf("]")) : authority.split(":")[0];
  if (!host || isPrivateHost(host)) throw new Error(field + " must use a public HTTPS URL");
}

function validateMetadata(metadata, prompt) {
  if (!metadata) return;
  for (const name of ["variant", "resolution", "aspect_ratio", "ratio", "omni_reference_task_type"]) {
    if (metadata[name] !== undefined && (typeof metadata[name] !== "string" || !metadata[name].trim()))
      throw new Error("metadata." + name + " must be a non-empty string");
  }
  if (metadata.variant && metadata.variant.length > 128) throw new Error("metadata.variant must be at most 128 characters");
  if (metadata.resolution && !["480p", "720p", "1080p"].includes(metadata.resolution.toLowerCase()))
    throw new Error("metadata.resolution must be 480P, 720P, or 1080P");
  if (metadata.omni_reference_task_type && !["auto", "reference", "extend"].includes(metadata.omni_reference_task_type.toLowerCase()))
    throw new Error("metadata.omni_reference_task_type must be auto, reference, or extend");
  if (metadata.aspect_ratio && metadata.ratio && metadata.aspect_ratio.toLowerCase() !== metadata.ratio.toLowerCase())
    throw new Error("metadata.aspect_ratio and metadata.ratio must match");
  if (metadata.content === undefined) return;
  if (metadata.content.length < 1 || metadata.content.length > 193) throw new Error("metadata.content must contain 1 to 193 items");
  const text = [];
  const roles = [];
  for (const item of metadata.content) {
    if (typeof item.type !== "string") throw new Error("metadata.content.type is required");
    if (item.type === "text") {
      if (typeof item.text !== "string" || !item.text.trim() || item.role !== undefined || item.image_url !== undefined || item.video_url !== undefined || item.audio_url !== undefined)
        throw new Error("text content requires non-empty text and does not accept a role or media URL");
      text.push(item.text);
      continue;
    }
    const field = { image_url: "image_url", video_url: "video_url", audio_url: "audio_url" }[item.type];
    if (!field || !item[field] || typeof item[field].url !== "string") throw new Error("metadata.content has an unsupported media type");
    for (const other of ["image_url", "video_url", "audio_url"]) if (other !== field && item[other] !== undefined)
      throw new Error("metadata.content type conflicts with its media URL");
    const validRoles = item.type === "image_url" ? ["reference_image", "first_frame", "last_frame"] :
      item.type === "video_url" ? ["reference_video"] : ["reference_audio"];
    if (item.role !== undefined && !validRoles.includes(item.role)) throw new Error("metadata.content role conflicts with its type");
    if (item.text !== undefined) throw new Error("media content cannot include text");
    validateMediaUrl(item[field].url, "metadata.content." + field, item.type === "image_url");
    roles.push(item.role || ({ image_url: "reference_image", video_url: "reference_video", audio_url: "reference_audio" })[item.type]);
  }
  if (text.length && text.join("\n") !== String(prompt || "")) throw new Error("metadata.content text must match prompt");
  return roles;
}

function validateDimensions(fields, metadata) {
  const width = firstValue(fields, "width");
  const height = firstValue(fields, "height");
  if ((width === undefined) !== (height === undefined)) throw new Error("width and height must be provided together");
  const dimensions = value => value === undefined ? undefined : Number(value);
  const w = dimensions(width);
  const h = dimensions(height);
  if (width !== undefined && (!Number.isInteger(w) || w <= 0 || w > 16384 || !Number.isInteger(h) || h <= 0 || h > 16384))
    throw new Error("width and height must be integers between 1 and 16384");
  const size = firstValue(fields, "size");
  let sizeMatch;
  if (size !== undefined) {
    sizeMatch = /^([1-9][0-9]{0,4})x([1-9][0-9]{0,4})$/.exec(String(size));
    if (!sizeMatch || Number(sizeMatch[1]) > 16384 || Number(sizeMatch[2]) > 16384)
      throw new Error('size must match "[1-9][0-9]{0,4}x[1-9][0-9]{0,4}" with dimensions up to 16384');
    if (![480, 720, 1080].includes(Math.min(Number(sizeMatch[1]), Number(sizeMatch[2]))))
      throw new Error("size short side must be 480, 720, or 1080 pixels");
    if (width !== undefined && (Number(sizeMatch[1]) !== w || Number(sizeMatch[2]) !== h))
      throw new Error("size must match width and height");
  }
  if (width !== undefined && ![480, 720, 1080].includes(Math.min(w, h)))
    throw new Error("width and height short side must be 480, 720, or 1080 pixels");
  const metadataRatio = metadata && (metadata.aspect_ratio || metadata.ratio);
  const ratio = firstValue(fields, "ratio") || metadataRatio;
  if (ratio !== undefined && String(ratio).toLowerCase() !== "adaptive" && !/^([1-9][0-9]?):([1-9][0-9]?)$/.test(String(ratio)))
    throw new Error("ratio must be a valid width:height value or adaptive");
  const ratioMatch = ratio && /^([1-9][0-9]?):([1-9][0-9]?)$/.exec(String(ratio));
  const actualWidth = width !== undefined ? w : sizeMatch && Number(sizeMatch[1]);
  const actualHeight = height !== undefined ? h : sizeMatch && Number(sizeMatch[2]);
  if (ratioMatch && actualWidth && actualHeight && Math.abs(actualWidth * Number(ratioMatch[2]) - actualHeight * Number(ratioMatch[1])) > Math.max(Number(ratioMatch[1]), Number(ratioMatch[2])))
    throw new Error("ratio must match width and height");
}

function multipartResolution(fields) {
  const named = firstValue(fields, "resolution.name");
  if (named !== undefined) {
    if (typeof named !== "string" || !named.trim()) throw new Error("resolution.name must be a non-empty string");
    return named;
  }
  const value = firstValue(fields, "resolution");
  if (value === undefined) return undefined;
  let resolution = value;
  if (typeof resolution === "string") {
    try { resolution = JSON.parse(resolution); } catch (_) { throw new Error("resolution must be a JSON object with name"); }
  }
  if (!resolution || typeof resolution !== "object" || Array.isArray(resolution) || typeof resolution.name !== "string" || !resolution.name.trim())
    throw new Error("resolution must be a JSON object with name");
  return resolution.name;
}

function validateMultipartFiles(fields, files, metadata) {
  const counts = new Map();
  let totalBytes = 0;
  let videoBytes = 0;
  for (const file of files || []) {
    if (!FILE_FIELDS.has(file.field)) throw new Error("unsupported video file field: " + file.field);
    counts.set(file.field, (counts.get(file.field) || 0) + 1);
    const size = Number(file.size || 0);
    if (Number.isFinite(size) && size > 0) {
      totalBytes += size;
      if (file.field === "input_reference" && size > 5 * 1024 * 1024) throw new Error("input_reference must be at most 5 MiB");
      if ((IMAGE_ALIASES.has(file.field) || file.field === "first_frame" || file.field === "last_frame") && size > 5 * 1024 * 1024)
        throw new Error("reference images must be at most 5 MiB each");
      if (file.field === "video[]") {
        if (size > 500 * 1024 * 1024) throw new Error("video files must be at most 500 MiB each");
        videoBytes += size;
      }
      if (file.field === "audio[]" && size > 100 * 1024 * 1024) throw new Error("audio files must be at most 100 MiB each");
    }
    if (["input_reference", "first_frame", "last_frame", ...IMAGE_ALIASES].includes(file.field)) {
      const mimeType = String(file.mimeType || "").split(";", 1)[0].trim().toLowerCase();
      if (mimeType && !IMAGE_MIME_TYPES.has(mimeType)) throw new Error(file.field + " must be a PNG, JPEG, or WebP image");
    }
  }
  if (totalBytes > 500 * 1024 * 1024 || videoBytes > 500 * 1024 * 1024) throw new Error("multipart reference files exceed 500 MiB total");
  for (const name of ["input_reference", "first_frame", "last_frame"]) if ((counts.get(name) || 0) > 1) throw new Error(name + " must be provided once");
  const hasImageFile = [...IMAGE_ALIASES].some(name => counts.has(name));
  const hasImageUrl = [...IMAGE_ALIASES].some(name => valuesFor(fields, name).length > 0);
  if (counts.has("input_reference") && (hasImageUrl || (metadata && metadata.content && metadata.content.some(item => item.type === "image_url"))))
    throw new Error("input_reference cannot be combined with an image URL");
  const roles = metadata && metadata.content ? metadata.content.map(item => item.role || ({ image_url: "reference_image", video_url: "reference_video", audio_url: "reference_audio" })[item.type]).filter(Boolean) : [];
  const hasReference = hasImageFile || counts.has("video[]") || counts.has("audio[]") ||
    [...IMAGE_ALIASES, "video[]", "audio[]"].some(name => valuesFor(fields, name).length > 0) ||
    roles.some(role => ["reference_image", "reference_video", "reference_audio"].includes(role));
  const hasInputReference = counts.has("input_reference") || valuesFor(fields, "input_reference").length > 0;
  const hasFirstFrame = hasInputReference || counts.has("first_frame") || valuesFor(fields, "first_frame").length > 0 || roles.includes("first_frame");
  const hasLastFrame = counts.has("last_frame") || valuesFor(fields, "last_frame").length > 0 || roles.includes("last_frame");
  const hasFrames = hasFirstFrame || hasLastFrame;
  if (hasInputReference && (counts.has("first_frame") || valuesFor(fields, "first_frame").length > 0 || roles.includes("first_frame")))
    throw new Error("input_reference cannot be combined with first_frame");
  if (hasFrames && hasReference) throw new Error("first/last frames cannot be combined with reference media");
  if (hasLastFrame && !hasFirstFrame) throw new Error("last_frame requires first_frame");
  const mode = firstValue(fields, "mode");
  if (mode === "frames" && hasReference) throw new Error("mode=frames cannot be combined with reference media");
  if (mode === "reference" && hasFrames) throw new Error("mode=reference cannot be combined with first/last frames");
}

function validateOptions(request) {
  const fields = request.fields || request;
  const value = name => firstValue(fields, name);
  if (request.multipart) {
    for (const name of ["model", "prompt", "input_reference", "image", "images", "first_frame", "last_frame", "mode", "resolution", "resolution.name", "resolution_name", "ratio", "generate_audio", "watermark", "metadata", "seconds", "duration", "size", "width", "height", "n"])
      firstValue(fields, name);
  }
  const metadata = normalizedMetadata(value("metadata"));
  const metadataRatio = metadata && (metadata.aspect_ratio || metadata.ratio);
  const ratio = value("ratio");
  if (ratio !== undefined && metadataRatio !== undefined && String(ratio).toLowerCase() !== String(metadataRatio).toLowerCase())
    throw new Error("ratio conflicts with metadata");
  const resolutionName = value("resolution_name");
  const namedResolution = request.multipart ? multipartResolution(fields) : undefined;
  for (const candidate of [resolutionName, namedResolution]) {
    if (candidate !== undefined && metadata && metadata.resolution && String(candidate).toLowerCase() !== String(metadata.resolution).toLowerCase())
      throw new Error("resolution conflicts with metadata.resolution");
    if (candidate !== undefined && resolutionName !== undefined && String(candidate).toLowerCase() !== String(resolutionName).toLowerCase())
      throw new Error("resolution_name conflicts with resolution.name");
  }
  validateDimensions(fields, metadata);
  const prompt = value("prompt");
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("prompt is required");
  const roles = validateMetadata(metadata, prompt) || [];
  const contentMediaCount = metadata && metadata.content ? metadata.content.filter(item => item.type !== "text").length : 0;
  const uploadedMedia = request.multipart ? (request.files || []).filter(file => ["input_reference", "first_frame", "last_frame", "video[]", "audio[]"].includes(file.field)).length : 0;
  const formMedia = request.multipart ? imageAliasCount(fields, request.files || []) + ["video[]", "audio[]"].reduce((count, name) => count + valuesFor(fields, name).length, 0) : 0;
  if (contentMediaCount + (request.multipart ? 0 : value("image") !== undefined ? 1 : 0) + uploadedMedia + formMedia > 192)
    throw new Error("content and top-level media may contain at most 192 items");
  const hasFrameRole = roles.includes("first_frame") || roles.includes("last_frame");
  const hasReferenceRole = roles.some(role => ["reference_image", "reference_video", "reference_audio"].includes(role));
  if ((hasFrameRole || value("image") !== undefined) && hasReferenceRole)
    throw new Error("first/last frames cannot be combined with reference media");
  if (roles.includes("last_frame") && !roles.includes("first_frame")) throw new Error("last_frame requires first_frame");
  if (!request.multipart && value("image") !== undefined) {
    if (hasFrameRole) throw new Error("first/last frames cannot be combined with reference media");
    validateMediaUrl(value("image"), "image", true);
  }
  if (request.multipart) {
    for (const name of ["input_reference", "image", "image[]", "images", "first_frame", "last_frame", "video[]", "audio[]"])
      for (const mediaUrl of valuesFor(fields, name)) validateMediaUrl(mediaUrl, name, false);
    const resolution = resolutionName || namedResolution;
    if (resolution !== undefined && (typeof resolution !== "string" || !resolution.trim())) throw new Error("resolution_name must be a non-empty string");
    validateMultipartFiles(fields, request.files || [], metadata);
  }
  const n = value("n");
  if (n !== undefined && !(typeof n === "number" && Number.isInteger(n) && n === 1) && n !== "1") throw new Error("n must be 1");
  const responseFormat = value("response_format");
  if (!request.multipart && responseFormat !== undefined && responseFormat !== "url") throw new Error("response_format must be url");
  const user = value("user");
  if (!request.multipart && user !== undefined && (typeof user !== "string" || user.length > 128)) throw new Error("user must be a string of at most 128 characters");
  if (request.multipart) {
    const mode = value("mode");
    if (mode !== undefined && mode !== "frames" && mode !== "reference") throw new Error("mode must be frames or reference");
    const generateAudio = value("generate_audio");
    if (generateAudio !== undefined && generateAudio !== true && generateAudio !== "true") throw new Error("generate_audio must be true");
    const watermark = value("watermark");
    if (watermark !== undefined && watermark !== false && watermark !== "false") throw new Error("watermark must be false");
  }
}

function requestSeconds(request) {
  const fields = request && request.fields;
  let secondsValue;
  let durationValue;
  if (fields) {
    const seconds = valuesFor(fields, "seconds");
    const duration = valuesFor(fields, "duration");
    if (seconds.length > 1 || duration.length > 1) throw new Error("seconds and duration must be provided once");
    secondsValue = seconds[0];
    durationValue = duration[0];
  } else {
    secondsValue = request && request.seconds;
    durationValue = request && request.duration;
  }
  if (secondsValue !== undefined && durationValue !== undefined && Number(secondsValue) !== Number(durationValue))
    throw new Error("seconds and duration must match");
  const raw = secondsValue !== undefined ? secondsValue : durationValue;
  if (raw === undefined) return 4;
  if (raw === "") throw new Error("seconds must be an integer between 1 and 3600");
  const seconds = Number(raw);
  if ((typeof raw === "string" && !/^[1-9][0-9]*$/.test(raw)) || !Number.isInteger(seconds) || seconds <= 0 || seconds > 3600)
    throw new Error("seconds must be an integer between 1 and 3600");
  return seconds;
}

function requestHeaders(ctx, includeIdempotency) {
  const auth = String(ctx.authHeader || ctx.apiKey || "").trim();
  if (!auth) throw new Error("影界 API Key 未提供");
  const headers = { Authorization: /^Bearer\s/i.test(auth) ? auth : "Bearer " + auth };
  if (includeIdempotency) {
    const requestHeaders = ctx.requestHeaders || {};
    const keyName = Object.keys(requestHeaders).find(name => name.toLowerCase() === "idempotency-key");
    headers["Idempotency-Key"] = keyName && requestHeaders[keyName] ? requestHeaders[keyName] : utils.sha256(ctx.publicTaskId).slice(0, 64);
  }
  return headers;
}

function combinationField(combination, name) {
  return (combination && combination.fields || []).find(field => field && field.key === name);
}

function selectedCombination(request, spec) {
  const fields = request.multipart ? request.fields || {} : request;
  const metadata = normalizedMetadata(firstValue(fields, "metadata"));
  const explicitMode = firstValue(fields, "mode");
  const content = metadata && Array.isArray(metadata.content) ? metadata.content : [];
  const files = request.multipart ? request.files || [] : [];
  const hasFrames = firstValue(fields, "input_reference") !== undefined || firstValue(fields, "image") !== undefined || firstValue(fields, "first_frame") !== undefined ||
    firstValue(fields, "last_frame") !== undefined || files.some(file => ["input_reference", "first_frame", "last_frame"].includes(file.field)) ||
    content.some(item => item.role === "first_frame" || item.role === "last_frame");
  const hasReferences = (request.multipart && (valuesFor(fields, "image").length || valuesFor(fields, "image[]").length || valuesFor(fields, "images").length ||
    valuesFor(fields, "video[]").length || valuesFor(fields, "audio[]").length || files.some(file => ["image", "image[]", "images", "video[]", "audio[]"].includes(file.field)))) ||
    content.some(item => item.type === "image_url" || item.type === "video_url" || item.type === "audio_url");
  const taskType = metadata && metadata.omni_reference_task_type;
  const mode = explicitMode || (["extend", "edit"].includes(String(taskType || "").toLowerCase()) ? String(taskType).toLowerCase() :
    hasReferences ? "reference" : hasFrames ? "frames" : "text");
  const combinations = (spec && spec.combinations || []).filter(combination => {
    const resolution = combinationField(combination, "resolution");
    return !spec.resolution || !resolution || !(resolution.options || []).length || (resolution.options || []).some(option =>
      String(option.value).toLowerCase() === String(spec.resolution || "").toLowerCase());
  });
  const matchingMode = combinations.find(combination => (combination.modes || []).some(value => String(value).toLowerCase() === String(mode).toLowerCase()));
  if (matchingMode) return matchingMode;
  if (combinations.some(combination => Array.isArray(combination.modes) && combination.modes.length))
    throw new Error("mode is not supported by the selected model");
  return combinations[0];
}

function imageAliasCount(fields, files) {
  let count = 0;
  for (const name of IMAGE_ALIASES) {
    const fileCount = (files || []).filter(file => file.field === name).length;
    count = Math.max(count, valuesFor(fields || {}, name).length + fileCount);
  }
  return count;
}

function mediaCounts(request) {
  const fields = request.multipart ? request.fields || {} : request;
  const metadata = normalizedMetadata(firstValue(fields, "metadata"));
  const counts = { image: 0, video: 0, audio: 0, references: 0, visual: false };
  const content = metadata && Array.isArray(metadata.content) ? metadata.content : [];
  for (const item of content) {
    if (item.role === "first_frame" || item.role === "last_frame") {
      counts.visual = true;
      continue;
    }
    if (item.type === "image_url") { counts.image++; counts.references++; counts.visual = true; }
    if (item.type === "video_url") { counts.video++; counts.references++; counts.visual = true; }
    if (item.type === "audio_url") { counts.audio++; counts.references++; }
  }
  if (!request.multipart) {
    if (firstValue(fields, "image") !== undefined) counts.visual = true;
    return counts;
  }
  counts.image = imageAliasCount(fields, request.files || []);
  counts.video = valuesFor(fields, "video[]").length;
  counts.audio = valuesFor(fields, "audio[]").length;
  for (const file of request.files || []) {
    if (["image", "image[]", "images"].includes(file.field)) counts.visual = true;
    if (file.field === "video[]") { counts.video++; counts.visual = true; }
    if (file.field === "audio[]") counts.audio++;
    if (["input_reference", "first_frame", "last_frame"].includes(file.field)) counts.visual = true;
  }
  counts.references += counts.image + counts.video + counts.audio;
  if (counts.image || counts.video) counts.visual = true;
  return counts;
}

function validateModelCapabilities(request, spec) {
  const numeric = value => value === null || value === undefined || value === "" ? NaN : Number(value);
  const combination = selectedCombination(request, spec);
  if (!combination) return;
  const fields = request.multipart ? request.fields || {} : request;
  const ratio = firstValue(fields, "ratio") || (() => {
    const metadata = normalizedMetadata(firstValue(fields, "metadata"));
    return metadata && (metadata.aspect_ratio || metadata.ratio);
  })();
  const ratioField = combinationField(combination, "ratio");
  if (ratio !== undefined && ratioField && (ratioField.options || []).length && !(ratioField.options || []).some(option =>
    String(option.value).toLowerCase() === String(ratio).toLowerCase()))
    throw new Error("ratio is not supported by the selected model");

  const durationField = combinationField(combination, "duration");
  if (durationField) {
    const duration = requestSeconds(request);
    const min = numeric(durationField.min);
    const max = numeric(durationField.max);
    const step = numeric(durationField.step);
    if (Number.isFinite(min) && duration < min || Number.isFinite(max) && duration > max)
      throw new Error("seconds is outside the selected model duration range");
    if (Number.isFinite(step) && step > 0 && Number.isFinite(min) && (duration - min) % step !== 0)
      throw new Error("seconds does not match the selected model duration step");
  }

  const counts = mediaCounts(request);
  for (const [name, count] of [["image", counts.image], ["video", counts.video], ["audio", counts.audio]]) {
    const limit = numeric(combination["max" + name[0].toUpperCase() + name.slice(1) + "s"]);
    const minimum = numeric(combination["min" + name[0].toUpperCase() + name.slice(1) + "s"]);
    if (Number.isFinite(limit) && count > limit) throw new Error(name + " references exceed the selected model limit");
    if (Number.isFinite(minimum) && count < minimum) throw new Error(name + " references are below the selected model minimum");
  }
  const totalLimit = numeric(combination.maxTotalReferences);
  if (Number.isFinite(totalLimit) && counts.references > totalLimit)
    throw new Error("references exceed the selected model limit");
  if (combination.audioRequiresVisual && counts.audio > 0 && !counts.visual)
    throw new Error("audio references require a visual reference for the selected model");
}

function validateSelectedSpec(request, spec) {
  if (!spec) return;
  const fields = request.multipart ? request.fields || {} : request;
  const metadata = normalizedMetadata(firstValue(fields, "metadata"));
  if (spec.resolution) {
    const resolutions = [firstValue(fields, "resolution_name"), request.multipart ? multipartResolution(fields) : undefined, metadata && metadata.resolution].filter(value => value !== undefined);
    for (const resolution of resolutions) if (String(resolution).toLowerCase() !== spec.resolution.toLowerCase())
      throw new Error("requested resolution conflicts with the selected model");
    const size = firstValue(fields, "size");
    const sizeMatch = typeof size === "string" ? /^([1-9][0-9]{0,4})x([1-9][0-9]{0,4})$/.exec(size) : null;
    if (sizeMatch && Math.min(Number(sizeMatch[1]), Number(sizeMatch[2])) !== Number.parseInt(spec.resolution, 10))
      throw new Error("size conflicts with the selected model resolution");
  }
  validateModelCapabilities(request, spec);
}

export function buildSubmitRequest(ctx) {
  const request = ctx.requestBody || {};
  let normalizedRequest = request;
  let normalizedFiles = ctx.files || [];
  if (request.multipart) {
    const normalized = normalizeCanvasMultipart(request.fields || {}, normalizedFiles);
    normalizedRequest = Object.assign({}, request, { fields: normalized.fields });
    normalizedFiles = normalized.files;
  } else {
    normalizedRequest = normalizeCanvasJson(request);
  }
  validateOptions(request.multipart ? Object.assign({}, normalizedRequest, { files: normalizedFiles }) : normalizedRequest);
  const headers = requestHeaders(ctx, true);
  const spec = friendlyModel(ctx, normalizedRequest);
  validateSelectedSpec(request.multipart ? Object.assign({}, normalizedRequest, { files: normalizedFiles }) : normalizedRequest, spec);
  const model = spec ? spec.code : modelFor(ctx);

  if (request.multipart) {
    const parts = [];
    const fields = supportedFields(normalizedRequest.fields, MULTIPART_FIELDS, true);
    fields.model = [model];
    if (spec) fields.metadata = [JSON.stringify(withVideoSpec(valuesFor(fields, "metadata")[0], spec))];
    for (const name of Object.keys(fields)) {
      const values = valuesFor(fields, name);
      for (const value of values) parts.push({ name: name, value: value });
    }
    for (const file of normalizedFiles) {
      parts.push({ name: file.field, fileRef: file.ref, filename: file.filename });
    }
    return { url: apiUrl(ctx, "/videos"), method: "POST", headers, bodyType: "multipart", parts };
  }

  return {
    url: apiUrl(ctx, "/videos"),
    method: "POST",
    headers: Object.assign(headers, { "Content-Type": "application/json" }),
    body: Object.assign(supportedFields(normalizedRequest, JSON_FIELDS, true), { model: model }, spec ? { metadata: withVideoSpec(normalizedRequest.metadata, spec) } : {}),
  };
}

export function convertResponse(_ctx, response) {
  if (response.status < 200 || response.status >= 300) return { error: { status: response.status, message: "影界模型列表读取失败" } };
  const body = typeof response.body === "string" ? JSON.parse(response.body) : response.body;
  if (!_ctx.state) {
    const ids = (body.data || []).map(item => typeof item === "string" ? item : item && item.id).filter(Boolean);
    return { next: { url: MODEL_CATALOG_URL, method: "GET" }, state: { ids: ids } };
  }
  const ids = new Set(_ctx.state.ids || []);
  const data = modelSpecs(body.data || []).filter(spec => ids.has(spec.code)).map(spec => ({ id: spec.label, object: "model" }));
  return { body: { object: "list", data: data } };
}

export function parseSubmitResponse(_ctx, response) {
  const body = response.body || {};
  const taskId = body.id || body.task_id;
  if (!taskId) {
    const error = body.error;
    const detail = error && (error.message || error.code) ? [error.code, error.message].filter(Boolean).join(": ") : body.message;
    throw new Error(detail || "影界响应中缺少视频任务 ID");
  }
  return { taskId: String(taskId), taskData: body };
}

export function extractUsage(ctx) {
  return { seconds: requestSeconds(ctx.requestBody || {}) };
}

export function extractUsageOnComplete(_task, _result, body) {
  const result = body || {};
  const raw = result.seconds !== undefined ? result.seconds : result.duration;
  const seconds = Number(raw);
  return Number.isInteger(seconds) && seconds > 0 && seconds <= 3600 ? { seconds: seconds } : {};
}

export function buildQueryRequest(ctx) {
  return { url: apiUrl(ctx, "/videos/" + encodeURIComponent(ctx.taskId)), method: "GET", headers: requestHeaders(ctx, false) };
}

export function parseTaskResult(_ctx, body) {
  body = body || {};
  const statuses = {
    queued: "QUEUED",
    pending: "QUEUED",
    processing: "IN_PROGRESS",
    in_progress: "IN_PROGRESS",
    completed: "SUCCESS",
    success: "SUCCESS",
    failed: "FAILURE",
    failure: "FAILURE",
    cancelled: "FAILURE",
  };
  const state = String(body.status || "").toLowerCase();
  const status = statuses[state] || "UNKNOWN";
  const result = { status: status };
  const progress = typeof body.progress === "string" ? parseFloat(body.progress.replace(/%$/, "")) : Number(body.progress);
  if (Number.isFinite(progress) && progress > 0 && progress < 100) result.progress = progress + "%";
  if (status === "FAILURE") {
    const error = body.error;
    result.reason = typeof error === "string" ? error : error && (error.code || error.message) ? [error.code, error.message].filter(Boolean).join(": ") : "影界视频任务失败";
  }
  if (status === "UNKNOWN") {
    const error = body.error;
    if (error) {
      result.status = "FAILURE";
      result.reason = typeof error === "string" ? error : [error.code, error.message].filter(Boolean).join(": ") || "影界请求失败";
    } else result.reason = "影界返回了无法识别的任务状态：" + String(body.status || "未提供状态");
  }
  return result;
}

export function listArtifacts(task) {
  return task.status === "SUCCESS" ? [{ key: "video", type: "video", mimeType: "video/mp4" }] : [];
}

export function buildContentRequest(ctx) {
  if (ctx.artifactKey !== "video") throw new Error("artifact_not_found");
  const headers = requestHeaders(ctx, false);
  const clientHeaders = ctx.clientRequest && ctx.clientRequest.headers || {};
  const range = Object.keys(clientHeaders).find(name => name.toLowerCase() === "range");
  if (range) {
    if (String(clientHeaders[range]).includes(",")) throw new Error("影界视频下载仅支持单段 Range");
    headers.Range = clientHeaders[range];
  }
  return {
    url: apiUrl(ctx, "/videos/" + encodeURIComponent(ctx.upstreamTaskId) + "/content"),
    method: ctx.clientRequest.method,
    headers,
  };
}

export const protocols = {
  openai_video: {
    decodeRequest: function (ctx) {
      if (!ctx.body || (ctx.body.kind !== "json" && ctx.body.kind !== "multipart")) throw new Error("JSON or multipart body required");
      if (ctx.body.kind === "json") {
        const request = ctx.body.value;
        if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("JSON object required");
        const normalized = normalizeCanvasJson(request);
        if (normalized.metadata !== undefined) normalized.metadata = normalizedMetadata(normalized.metadata);
        if (!String(normalized.prompt || "").trim()) throw new Error("prompt is required");
        requestSeconds(normalized);
        validateOptions(normalized);
        return {
          kind: "submit",
          model: ctx.model,
          action: "video_generation",
          requestBody: Object.assign(normalized, { model: ctx.model }),
        };
      }

      const normalized = normalizeCanvasMultipart(ctx.body.fields || {}, ctx.body.files || []);
      const fields = normalized.fields;
      const prompt = valuesFor(fields, "prompt");
      if (prompt.length !== 1 || !String(prompt[0] || "").trim()) throw new Error("prompt is required once");
      const normalizedFields = {};
      for (const name of Object.keys(fields)) normalizedFields[name] = valuesFor(fields, name).slice();
      if (normalizedFields.metadata) normalizedFields.metadata = [JSON.stringify(normalizedMetadata(valuesFor(normalizedFields, "metadata")[0]))];
      normalizedFields.model = [ctx.model];
      const requestBody = { multipart: true, fields: normalizedFields };
      requestSeconds(requestBody);
      validateOptions(Object.assign({}, requestBody, { files: normalized.files }));
      return { kind: "submit", model: ctx.model, action: "video_generation", requestBody: requestBody };
    },
    render: function (_ctx, task) {
      if (task.data && typeof task.data === "object" && !Array.isArray(task.data)) return task.data;
      return { object: "video" };
    },
  },
};
