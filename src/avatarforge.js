import { ApiError } from "./api-error.js";
import { requestJson } from "./http.js";

const UNSUPPORTED_S3_PRO_FREE_SETTINGS = new Set([
  "normalizeloudness",
  "topp",
  "textnormalization",
]);

function availableImage(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    const expires = url.searchParams.get("Expires");
    return url.protocol === "https:" && (!expires || Number(expires) * 1000 > Date.now() + 60_000);
  } catch {
    return false;
  }
}

export function readVideoFields(record) {
  const videoTitle = typeof record.Title === "string" ? record.Title.trim() : "";
  const customScript = typeof record.Script === "string" ? record.Script : "";
  const reference = record["Thumb Reference URL"];
  const referenceThumbnailUrl = typeof reference === "string" ? reference.trim() : "";
  if (!videoTitle) throw new ApiError("El registro no tiene Title", { code: "invalid_record" });
  if (!customScript.trim()) throw new ApiError("El registro no tiene Script", { code: "invalid_record" });
  if (reference != null && typeof reference !== "string") {
    throw new ApiError("Thumb Reference URL debe contener texto o quedar vacío", { code: "invalid_record" });
  }
  if (referenceThumbnailUrl && !URL.canParse(referenceThumbnailUrl)) {
    throw new ApiError("Thumb Reference URL no es una URL válida", { code: "invalid_record" });
  }
  if (referenceThumbnailUrl && !["http:", "https:"].includes(new URL(referenceThumbnailUrl).protocol)) {
    throw new ApiError("Thumb Reference URL debe usar HTTP o HTTPS", { code: "invalid_record" });
  }
  return { videoTitle, customScript, ...(referenceThumbnailUrl ? { referenceThumbnailUrl } : {}) };
}

function findCatalogLook(catalog, selection) {
  for (const avatar of catalog?.avatars ?? []) {
    if (avatar.avatar_id !== selection.avatarId && avatar.group_id !== selection.groupId) continue;
    const look = avatar.looks?.find((item) => item.look_id === selection.lookId &&
      item.is_valid !== false && availableImage(item.image_url));
    if (look) return { avatar, look };
  }
  return null;
}

function profileVoice(profile, preset) {
  if (!preset.voice) return readProfileVoice(profile.voice, preset.name);

  const saved = profile.voice;
  const sameModel = saved?.provider === preset.voice.provider && saved?.model === preset.voice.model;
  return readProfileVoice({
    ...(sameModel ? saved : {}),
    ...preset.voice,
  }, preset.name);
}

function readProfileVoice(voice, profileName) {
  if (!voice || typeof voice.method !== "string" || !voice.method.trim() ||
      typeof voice.provider !== "string" || !voice.provider.trim()) {
    throw new ApiError(`El perfil ${profileName} no devolvió una voz válida. Guarda la voz en AvatarForge y reintenta`, {
      code: "invalid_profile_voice",
    });
  }

  const payload = { method: voice.method, provider: voice.provider };
  const fields = {
    voiceId: "voice_id",
    model: "model",
    customVoiceUrl: "custom_voice_url",
    voiceSettings: "voice_settings",
    realismMode: "realism_mode",
    realismSmart: "realism_smart",
    outsideMode: "outside_mode",
    outsideEnvironment: "outside_environment",
  };
  for (const [name, alias] of Object.entries(fields)) {
    if (Object.hasOwn(voice, name)) payload[name] = voice[name];
    else if (Object.hasOwn(voice, alias)) payload[name] = voice[alias];
  }

  const usesFishAudio = [voice.method, voice.provider].some((value) =>
    value.toLowerCase().replace(/[\s_-]/g, "").startsWith("fishaudio"));
  if (usesFishAudio && (typeof payload.voiceId !== "string" || !payload.voiceId.trim())) {
    throw new ApiError(`La voz Fish Audio de ${profileName} no devolvió un ID. Guarda el ID personalizado en AvatarForge y reintenta`, {
      code: "missing_profile_voice_id",
    });
  }

  if (usesFishAudio && payload.model === "s3-pro-free" &&
      payload.voiceSettings && typeof payload.voiceSettings === "object" &&
      !Array.isArray(payload.voiceSettings)) {
    payload.voiceSettings = Object.fromEntries(
      Object.entries(payload.voiceSettings).filter(([key]) =>
        !UNSUPPORTED_S3_PRO_FREE_SETTINGS.has(key.replace(/_/g, "").toLowerCase())),
    );
  }
  return payload;
}

function avatarSettings(selection, { avatar, look }) {
  function catalogLook(item) {
    return {
      lookId: item.look_id,
      name: item.name,
      index: item.index ?? 0,
      imageUrl: item.image_url,
      isValid: item.is_valid !== false,
      status: item.status ?? "",
    };
  }
  const selectedLook = catalogLook(look);
  const looks = avatar.looks.filter((item) => item.is_valid !== false && availableImage(item.image_url)).map(catalogLook);
  const primaryLook = looks.find((item) => item.lookId === (avatar.primary_look_id ?? avatar.primaryLookId))
    ?? looks.find((item) => item.lookId === avatar.avatar_id)
    ?? selectedLook;
  return {
    selectedAvatar: {
      name: avatar.name,
      index: avatar.index ?? 0,
      avatarImageUrl: primaryLook.imageUrl,
      avatarId: selection.avatarId,
      groupId: selection.groupId,
      primaryLookId: primaryLook.lookId,
      numLooks: looks.length,
      looks,
    },
    selectedLook,
    avatarId: selection.avatarId,
    avatarGroupId: selection.groupId,
    lookId: selection.lookId,
    lookImageUrl: look.image_url,
    displayMode: "always-on",
    position: "corner",
    corner: "bottom-right",
    marginX: 40,
    marginY: 40,
    sizePercent: 30,
    shape: "circle",
    zoom: 1,
    cropOffsetX: 0,
    cropOffsetY: 0,
    overlayCoveragePercent: 30,
    averageSegmentLength: 15,
    segmentLengthVariance: 0.3,
    minGapBetweenSegments: 5,
    startWithAvatar: false,
    endWithAvatar: false,
  };
}

export class AvatarForgeClient {
  constructor(config) {
    this.config = config;
  }

  request(path, options = {}) {
    return requestJson(`${this.config.baseUrl}/api/v1${path}`, {
      headers: { Authorization: `Bearer ${this.config.apiKey}` },
      timeoutMs: this.config.timeoutMs,
      ...options,
    });
  }

  async prepareJob(record, preset) {
    const fields = readVideoFields(record);
    let profileId = preset.avatarProfileId;
    if (!profileId) {
      const profiles = await this.request("/avatars");
      const matches = Array.isArray(profiles)
        ? profiles.filter((item) => item.name === preset.avatarProfileName)
        : [];
      if (matches.length !== 1 || !matches[0].id) {
        throw new ApiError(`Se necesita un único perfil llamado ${preset.avatarProfileName} en AvatarForge. Configura su ID si hay duplicados o si cambió de nombre`, {
          code: "avatar_profile_lookup_failed",
        });
      }
      profileId = matches[0].id;
    }
    const profile = await this.request(`/avatars/${encodeURIComponent(profileId)}`);
    if (profile?.id !== profileId) {
      throw new ApiError("AvatarForge no devolvió el perfil solicitado", { code: "invalid_avatar_profile" });
    }
    const voice = profileVoice(profile, preset);
    const saved = profile.look ?? {};
    const selection = preset.payload.keepLook && preset.look ? preset.look : {
      avatarId: saved.avatar_id ?? saved.avatarId ?? preset.look?.avatarId,
      groupId: saved.avatar_group_id ?? saved.avatarGroupId ?? saved.group_id ?? saved.groupId ?? preset.look?.groupId,
      lookId: saved.look_id ?? saved.lookId ?? preset.look?.lookId,
    };
    if (!selection.avatarId || !selection.groupId || !selection.lookId) {
      throw new ApiError(`El perfil ${preset.name} no devolvió un avatar y look completos. Revisa el perfil guardado`, { code: "invalid_avatar_look" });
    }
    let match = findCatalogLook(await this.request("/avatars/catalog"), selection);
    if (!match) {
      match = findCatalogLook(await this.request("/avatars/catalog/refresh", { method: "POST" }), selection);
    }
    if (!match) {
      throw new ApiError(`AvatarForge no encontró una imagen vigente para el look de ${preset.name}`, {
        code: "avatar_look_unavailable",
      });
    }
    return {
      ...preset.payload,
      ...fields,
      avatarProfileId: profileId,
      voice,
      aiAvatar: avatarSettings(selection, match),
    };
  }

  async createJob(payload) {
    const response = await this.request("/jobs", { method: "POST", body: payload });
    if (typeof response?.job_id !== "string" || !response.job_id.trim()) {
      throw new ApiError("AvatarForge no devolvió job_id. Verifica la cola antes de reenviar", {
        code: "missing_job_id",
      });
    }
    return { jobId: response.job_id, status: response.status };
  }

  getJob(jobId) {
    return this.request(`/jobs/${encodeURIComponent(jobId)}`);
  }

  retryJob(jobId) {
    return this.request(`/jobs/${encodeURIComponent(jobId)}/retry`, { method: "POST" });
  }

  resumeJob(jobId) {
    return this.request(`/jobs/${encodeURIComponent(jobId)}/resume`, { method: "POST" });
  }
}
