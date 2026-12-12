import "./styles.css";
import {
  HostSession,
  VIDEO_MAX_BITRATE,
  type HostRoomInfo,
  type ViewerSendStats,
} from "@streamae/shared";
import { SystemAudioBridge, type LoopbackMeta } from "./pcm-stream.ts";

type CaptureSource = {
  id: string;
  name: string;
  kind: "screen" | "window";
  thumbnail: string;
  icon: string | null;
};

type AudioSession = {
  pid: number;
  name: string;
  exe: string;
};

type AudioChoice = {
  mode: "all" | "app" | "except";
  pid?: number;
};

type LoopbackOptions = {
  mode?: AudioChoice["mode"];
  pid?: number;
};

declare global {
  interface Window {
    __streamaeHangUp?: () => Promise<void>;
    streamae?: {
      listSources: () => Promise<CaptureSource[]>;
      selectSource?: (id: string) => Promise<boolean>;
      setAudioMode?: (enabled: boolean) => Promise<boolean>;
      startLoopback?: (options?: LoopbackOptions) => Promise<LoopbackMeta>;
      stopLoopback?: () => Promise<boolean>;
      listAudioSessions?: () => Promise<AudioSession[]>;
      onLoopbackPcm?: (handler: (chunk: ArrayBuffer | Uint8Array) => void) => () => void;
      copyText?: (text: string) => Promise<boolean>;
      openUrl?: (url: string) => Promise<boolean>;
      hostToken?: () => Promise<string>;
    };
  }
}

const root = document.querySelector<HTMLDivElement>("#app");
if (!root) throw new Error("#app ausente");
const app = root;

const session = new HostSession();
const audioBridge = new SystemAudioBridge();
let stopPcmListen: (() => void) | null = null;
let room: HostRoomInfo | null = null;
let sources: CaptureSource[] = [];
let selectedId: string | null = null;
let viewerCount = 0;
let liveName = "";
let error = "";
let busy = false;
let copyLabel = "Copiar link";
let publicBaseUrl = "";
let audioSessions: AudioSession[] = [];
let audioChoice: AudioChoice = { mode: "all" };
let audioChoiceTouched = false;
let audioListError = "";
let sendStats: ViewerSendStats[] = [];

const STATS_INTERVAL_MS = 2000;

function defaultSignaling(): string {
  return localStorage.getItem("streamae.signaling") || "ws://127.0.0.1:8787/ws";
}

let envHostToken = "";

function defaultHostToken(): string {
  return localStorage.getItem("streamae.hostToken") || envHostToken;
}

function isLoopback(url: string): boolean {
  return /localhost|127\.0\.0\.1/.test(url);
}

function roomLinks(info: HostRoomInfo): {
  local: string;
  share: string;
  publicShare: string;
  adapter: string;
  subnet: string;
} {
  const local = info.joinUrls.find((url) => isLoopback(url)) ?? info.joinUrl;
  const shareNet = info.networks?.[0];
  const lanShare = shareNet?.url ?? info.joinUrls.find((url) => !isLoopback(url)) ?? local;
  const publicShare =
    info.joinUrls.find((url) => url.startsWith("https://") && !isLoopback(url)) ||
    (publicBaseUrl ? `${publicBaseUrl.replace(/\/$/, "")}/room/${info.room}` : "");
  const parts = (shareNet?.ip ?? "").split(".");
  const subnet = parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}` : "";
  return {
    local,
    share: publicShare || lanShare,
    publicShare,
    adapter: shareNet?.name ?? "",
    subnet,
  };
}

function render(): void {
  if (!room) {
    app.innerHTML = `
      <main class="app">
        <header class="brand">
          <h1>Streamae</h1>
          <p>Você instala uma coisa. Seus amigos só abrem o link.</p>
        </header>
        <section class="card">
          <label class="field">
            <span>Servidor de signaling</span>
            <input id="signaling" value="${escapeHtml(defaultSignaling())}" spellcheck="false" />
          </label>
          <label class="field" style="margin-top:12px">
            <span>Token do host</span>
            <input id="host-token" value="${escapeHtml(defaultHostToken())}" spellcheck="false" autocomplete="off" />
          </label>
          <p class="muted" style="margin:12px 0 0">
            ${publicBaseUrl
              ? `Túnel HTTPS pronto: ${escapeHtml(publicBaseUrl)}`
              : "Para amigos fora da sua rede, suba o servidor com <code>npm run dev:public</code> e depois crie a sala. Token só é preciso se o signaling não for este PC."}
          </p>
          <div style="height:12px"></div>
          <button class="primary" id="create" ${busy ? "disabled" : ""}>Criar sala</button>
          <p class="error">${escapeHtml(error)}</p>
        </section>
      </main>
    `;
    document.querySelector("#create")?.addEventListener("click", () => void createRoom());
    return;
  }

  const screens = sources.filter((item) => item.kind === "screen");
  const windows = sources.filter((item) => item.kind === "window");
  const { local, share, publicShare, adapter, subnet } = roomLinks(room);
  const networkHint = publicShare
    ? "Este link funciona pela internet. O amigo só precisa abrir no Chrome, Edge ou Firefox — sem instalar nada."
    : publicBaseUrl
      ? "O túnel já está no ar. Encerre a sala e crie outra para gerar o link https."
      : `Sem túnel, o amigo precisa estar na faixa <strong>${escapeHtml(subnet)}</strong> (${escapeHtml(adapter || "Ethernet")}). Para qualquer rede, rode <code>npm run dev:public</code> e crie a sala de novo.`;

  app.innerHTML = `
    <main class="app">
      <header class="brand">
        <h1>Streamae</h1>
        <p>Envie o link. O vídeo vai direto deste computador para cada espectador.</p>
      </header>
      <section class="card">
        <div class="meta">
          <strong class="live">${liveName ? "<i></i> Ao vivo" : "Sala pronta"}</strong>
          <span class="muted">${viewerCount} espectador${viewerCount === 1 ? "" : "es"}</span>
        </div>
        <p class="room-code">${room.room}</p>
        <div class="link-block">
          <p class="section-title">Neste computador</p>
          <p class="link">${local}</p>
          <button class="ghost" id="open-local" type="button">Abrir viewer</button>
        </div>
        <div class="link-block">
          <p class="section-title">${publicShare ? "Link público (amigos em qualquer rede)" : `Rede local${adapter ? ` · ${escapeHtml(adapter)}` : ""}`}</p>
          <p class="link">${share}</p>
          <p class="muted">${networkHint}</p>
          <div class="row" style="margin-top:12px">
            <button class="ghost" id="copy" type="button">${copyLabel}</button>
            <button class="danger" id="end" type="button">Encerrar sala</button>
          </div>
        </div>
        <div class="stats" id="stats">${statsHtml()}</div>
        <p class="error">${escapeHtml(error)}</p>
      </section>
      <section>
        <div class="meta">
          <p class="section-title" style="margin:0">Telas</p>
          <button class="ghost" id="refresh" type="button">Atualizar</button>
        </div>
        <div class="sources">${sourceButtons(screens)}</div>
        <p class="section-title">Janelas</p>
        <div class="sources">${sourceButtons(windows)}</div>
        <label class="field audio-field">
          <span>Áudio da transmissão</span>
          <select id="audio-source">${audioOptions()}</select>
        </label>
        <p class="muted audio-hint">
          ${audioListError
            ? escapeHtml(audioListError)
            : "Se o amigo ouvir a própria voz no Discord, escolha “todo o sistema, sem Discord” ou só o jogo."}
        </p>
      </section>
    </main>
  `;

  const copyButton = document.querySelector<HTMLButtonElement>("#copy");
  if (copyLabel === "Copiado") {
    copyButton?.classList.add("copied");
  }

  copyButton?.addEventListener("click", () => void copyLink(share));
  document.querySelector("#open-local")?.addEventListener("click", () => void openLocal(local));
  document.querySelector("#end")?.addEventListener("click", () => void hangUp());
  document.querySelector("#refresh")?.addEventListener("click", () => void loadSources());
  document.querySelector("#audio-source")?.addEventListener("change", (event) => {
    const value = (event.target as HTMLSelectElement).value;
    audioChoice = parseAudioChoice(value);
    audioChoiceTouched = true;
    if (selectedId && liveName) void shareSource(selectedId);
  });
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-source]")) {
    button.addEventListener("click", () => void shareSource(button.dataset.source!));
  }
}

function mbps(value: number | null): string {
  if (value == null) return "—";
  return (value / 1_000_000).toLocaleString("pt-BR", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

function percent(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

type Verdict = { tone: "ok" | "cap" | "warn"; label: string; text: string };

function verdict(item: ViewerSendStats): Verdict {
  const cap = `${mbps(VIDEO_MAX_BITRATE)} Mb/s`;
  if (item.limit === "cpu") {
    return {
      tone: "warn",
      label: "CPU",
      text: "O encoder deste PC não está dando conta: a imagem cai por falta de CPU, não de rede.",
    };
  }

  // "bandwidth" no WebRTC quer dizer que o bitrate liberado ao encoder é pouco
  // para a imagem e ele já está cortando fps/nitidez. Isso acontece tanto por
  // rede fraca quanto pelo teto do projeto; a estimativa de banda separa os dois.
  const degraded = item.limit === "bandwidth";
  const usingAll =
    item.bitrate != null && item.targetBitrate != null && item.bitrate >= item.targetBitrate * 0.8;
  if (!degraded && !usingAll) {
    return {
      tone: "ok",
      label: "OK",
      text: "Sem limitação agora: a imagem atual não pede mais bitrate.",
    };
  }

  const cutting = degraded ? " O encoder está cortando fps/nitidez para caber." : "";
  const networkBelowCap =
    item.availableBitrate != null
      ? item.availableBitrate < VIDEO_MAX_BITRATE
      : (item.targetBitrate ?? 0) < VIDEO_MAX_BITRATE * 0.9;
  if (networkBelowCap) {
    const estimate = item.availableBitrate ?? item.targetBitrate;
    return {
      tone: "warn",
      label: "Rede",
      text: `A rede até este espectador só sustenta cerca de ${mbps(estimate)} Mb/s, abaixo do teto de ${cap}.${cutting}`,
    };
  }
  return {
    tone: degraded ? "warn" : "cap",
    label: "Teto",
    text: degraded
      ? `A rede aguenta mais, mas o teto de ${cap} do projeto é pouco para esta imagem.${cutting}`
      : `Usando todo o teto de ${cap} do projeto. A rede aguenta mais.`,
  };
}

function statsHtml(): string {
  if (!liveName) return "";
  const title = `<p class="section-title">Qualidade do envio</p>`;
  if (sendStats.length === 0) {
    return `${title}<p class="muted">${
      viewerCount > 0 ? "Medindo…" : "Os números aparecem quando alguém entra na sala."
    }</p>`;
  }

  const measured = sendStats.filter((item) => item.bitrate != null);
  const total = measured.reduce((sum, item) => sum + (item.bitrate ?? 0), 0);
  const summary = measured.length
    ? `Upload de vídeo: ${mbps(total)} Mb/s para ${sendStats.length} espectador${sendStats.length === 1 ? "" : "es"}`
    : "Medindo…";

  const rows = sendStats
    .map((item, index) => {
      const result = verdict(item);
      const network = [
        item.rttMs == null ? "" : `${Math.round(item.rttMs)} ms`,
        item.lossPercent == null
          ? ""
          : `perda ${item.lossPercent.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`,
        item.availableBitrate == null ? "" : `banda estimada ${mbps(item.availableBitrate)} Mb/s`,
        item.relayed ? "via TURN" : "conexão direta",
      ].filter(Boolean);
      const history =
        item.limitedByBandwidth >= 0.005 || item.limitedByCpu >= 0.005
          ? `<p class="muted">Desde o início: faltou bitrate em ${percent(item.limitedByBandwidth)} do tempo · faltou CPU em ${percent(item.limitedByCpu)}</p>`
          : "";
      return `
        <div class="stat">
          <div class="stat-head">
            <strong>Espectador ${index + 1}</strong>
            <span class="badge ${result.tone}">${result.label}</span>
          </div>
          <p>${item.width}×${item.height} · ${Math.round(item.fps)} fps · ${mbps(item.bitrate)} de ${mbps(item.targetBitrate)} Mb/s · ${escapeHtml(item.codec || "?")}${item.encoder ? ` (${escapeHtml(item.encoder)})` : ""}</p>
          <p class="muted">${network.join(" · ")}</p>
          <p class="muted">${result.text}</p>
          ${history}
        </div>
      `;
    })
    .join("");

  return `${title}<p class="muted">${summary}</p>${rows}`;
}

// Atualiza só o bloco de estatísticas: render() recria a tela inteira e
// fecharia o seletor de áudio a cada leitura.
async function refreshStats(): Promise<void> {
  if (!room || !liveName) {
    sendStats = [];
    return;
  }
  sendStats = await session.getStats();
  const target = document.querySelector<HTMLElement>("#stats");
  if (target) target.innerHTML = statsHtml();
}

const MULTI_PROCESS_EXES = new Set([
  "discord",
  "chrome",
  "msedge",
  "firefox",
  "slack",
  "teams",
  "spotify",
]);

function sessionKey(session: AudioSession): string {
  const exe = session.exe.trim().toLowerCase();
  if (exe && (MULTI_PROCESS_EXES.has(exe) || isCommsSession(session))) return `exe:${exe}`;
  return `pid:${session.pid}`;
}

function listedSessions(): AudioSession[] {
  const seen = new Set<string>();
  const unique: AudioSession[] = [];
  for (const session of audioSessions) {
    const key = sessionKey(session);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(session);
  }
  return unique;
}

function sessionByPid(pid?: number): AudioSession | undefined {
  if (!pid) return undefined;
  return listedSessions().find((item) => item.pid === pid);
}

function isCommsSession(session: AudioSession): boolean {
  const text = `${session.exe} ${session.name}`.toLowerCase();
  return ["discord", "slack", "teams", "zoom", "whatsapp", "telegram"].some((name) => text.includes(name));
}

function isDiscordSession(session: AudioSession): boolean {
  return isCommsSession(session) && `${session.exe} ${session.name}`.toLowerCase().includes("discord");
}

function defaultAudioChoice(): AudioChoice {
  const discord = listedSessions().find(isDiscordSession);
  return discord ? { mode: "except", pid: discord.pid } : { mode: "all" };
}

function resolveAudioChoice(choice: AudioChoice): AudioChoice {
  if (choice.mode === "all") return choice;
  const sessions = listedSessions();
  if (choice.pid && sessions.some((item) => item.pid === choice.pid)) return choice;
  if (choice.mode === "except") {
    const discord = sessions.find(isDiscordSession);
    if (discord) return { mode: "except", pid: discord.pid };
  }
  return { mode: "all" };
}

function audioChoiceValue(choice: AudioChoice): string {
  return choice.mode === "all" ? "all" : `${choice.mode}:${choice.pid}`;
}

function parseAudioChoice(value: string): AudioChoice {
  if (value === "all") return { mode: "all" };
  const [mode, pid] = value.split(":");
  if ((mode === "app" || mode === "except") && Number(pid) > 0) {
    return { mode, pid: Number(pid) };
  }
  return { mode: "all" };
}

function audioChoiceLabel(choice: AudioChoice): string {
  if (choice.mode === "all") return "todo o sistema";
  const name = sessionByPid(choice.pid)?.name ?? `PID ${choice.pid}`;
  return choice.mode === "except" ? `sistema sem ${name}` : name;
}

function audioOptions(): string {
  const current = audioChoiceValue(audioChoice);
  const option = (value: string, label: string) =>
    `<option value="${value}" ${value === current ? "selected" : ""}>${escapeHtml(label)}</option>`;

  const sessions = listedSessions();
  const parts = [option("all", "Todo o sistema (mixer completo)")];
  for (const session of sessions.filter(isCommsSession)) {
    parts.push(option(`except:${session.pid}`, `Todo o sistema, sem ${session.name}`));
  }
  for (const session of sessions) {
    parts.push(option(`app:${session.pid}`, `Somente ${session.name}`));
  }
  return parts.join("");
}

function sourceButtons(items: CaptureSource[]): string {
  if (items.length === 0) {
    return `<p class="muted">Nenhuma fonte encontrada.</p>`;
  }
  return items
    .map(
      (item) => `
        <button class="source ${selectedId === item.id ? "selected" : ""}" data-source="${item.id}" type="button">
          <img src="${item.thumbnail}" alt="" />
          <span>${escapeHtml(item.name)}</span>
        </button>
      `,
    )
    .join("");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function copyLink(url: string): Promise<void> {
  try {
    if (window.streamae?.copyText) {
      await window.streamae.copyText(url);
    } else {
      await navigator.clipboard.writeText(url);
    }
    copyLabel = "Copiado";
    render();
    window.setTimeout(() => {
      copyLabel = "Copiar link";
      if (room) render();
    }, 1600);
  } catch {
    error = "Não foi possível copiar. Selecione o link e copie manualmente.";
    render();
  }
}

async function openLocal(url: string): Promise<void> {
  if (window.streamae?.openUrl) {
    await window.streamae.openUrl(url);
    return;
  }
  window.open(url, "_blank", "noopener");
}

async function createRoom(): Promise<void> {
  const input = document.querySelector<HTMLInputElement>("#signaling");
  const tokenInput = document.querySelector<HTMLInputElement>("#host-token");
  const url = input?.value.trim() || defaultSignaling();
  const token = tokenInput?.value.trim() || "";
  localStorage.setItem("streamae.signaling", url);
  localStorage.setItem("streamae.hostToken", token);
  busy = true;
  error = "";
  render();
  try {
    await session.start(
      url,
      {
        onRoom: (info) => {
          room = info;
          render();
        },
        onViewerCount: (count) => {
          viewerCount = count;
          render();
        },
        onError: (message) => {
          error = message;
          busy = false;
          render();
        },
        onClosed: (reason) => {
          error = reason;
          room = null;
          liveName = "";
          selectedId = null;
          viewerCount = 0;
          busy = false;
          render();
        },
        onPublicUrl: (url) => {
          publicBaseUrl = url;
          render();
        },
      },
      token,
    );
    await loadSources();
  } catch (err) {
    error = err instanceof Error ? err.message : "Falha ao criar a sala.";
    busy = false;
    render();
  }
}

async function loadSources(): Promise<void> {
  if (!window.streamae) {
    error = "Abra este host pelo aplicativo desktop.";
    render();
    return;
  }
  sources = await window.streamae.listSources();
  await loadAudioSessions();
  render();
}

async function loadAudioSessions(): Promise<void> {
  if (!window.streamae?.listAudioSessions) return;
  try {
    audioSessions = await window.streamae.listAudioSessions();
    audioListError = "";
    audioChoice = audioChoiceTouched ? resolveAudioChoice(audioChoice) : defaultAudioChoice();
  } catch (err) {
    audioSessions = [];
    audioListError =
      err instanceof Error
        ? err.message
        : "Não foi possível listar os aplicativos do mixer de áudio.";
  }
}

async function captureVideo(sourceId: string): Promise<MediaStream> {
  await window.streamae?.setAudioMode?.(false);
  await window.streamae?.selectSource?.(sourceId);
  return navigator.mediaDevices.getDisplayMedia({
    video: {
      width: { ideal: 1920, max: 1920 },
      height: { ideal: 1080, max: 1080 },
      frameRate: { ideal: 30, max: 30 },
    },
    audio: false,
  });
}

async function prepareAudioTrack(track: MediaStreamTrack): Promise<void> {
  track.contentHint = "music";
  await track
    .applyConstraints({
      echoCancellation: false,
      autoGainControl: false,
      noiseSuppression: false,
    })
    .catch(() => undefined);
}

async function captureWasapiAudio(): Promise<MediaStreamTrack[]> {
  if (!window.streamae?.startLoopback || !window.streamae.onLoopbackPcm) {
    return [];
  }

  stopPcmListen?.();
  audioBridge.stop();
  await window.streamae.stopLoopback?.();
  await loadAudioSessions();
  audioChoice = resolveAudioChoice(audioChoice);

  const meta = await window.streamae.startLoopback({
    mode: audioChoice.mode,
    pid: audioChoice.pid,
  });
  const track = audioBridge.start(meta);
  stopPcmListen = window.streamae.onLoopbackPcm((chunk) => {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    audioBridge.push(copy.buffer, meta.format);
  });
  await prepareAudioTrack(track);
  return [track];
}

async function captureWithSystemAudio(sourceId: string): Promise<{ stream: MediaStream; audioError: string }> {
  const stream = await captureVideo(sourceId);
  try {
    const audioTracks = await captureWasapiAudio();
    for (const track of audioTracks) {
      stream.addTrack(track);
    }
    return { stream, audioError: "" };
  } catch (err) {
    return {
      stream,
      audioError: err instanceof Error ? err.message : "Não foi possível capturar o áudio escolhido.",
    };
  }
}

async function shareSource(id: string): Promise<void> {
  const source = sources.find((item) => item.id === id);
  if (!source) return;
  selectedId = id;

  try {
    await audioBridge.unlock();
    const { stream, audioError } = await captureWithSystemAudio(id);
    await session.setStream(stream);
    const hasAudio = stream.getAudioTracks().length > 0;
    liveName = hasAudio ? `${source.name} · ${audioChoiceLabel(audioChoice)}` : source.name;
    error = hasAudio
      ? ""
      : audioError || "Vídeo no ar, mas o áudio do sistema não pôde ser capturado neste Windows.";
    render();
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    error = /could not start video source|NotReadableError/i.test(message)
      ? "O Windows bloqueou a captura dessa tela. Feche o Streamae se ele foi aberto como administrador e escolha a tela de novo."
      : message || "Não foi possível capturar essa fonte.";
    render();
  }
}

async function hangUp(): Promise<void> {
  stopPcmListen?.();
  stopPcmListen = null;
  audioBridge.stop();
  await window.streamae?.stopLoopback?.();
  await session.hangUp();
  room = null;
  liveName = "";
  selectedId = null;
  viewerCount = 0;
  busy = false;
  if (document.visibilityState !== "hidden") render();
}

window.setInterval(() => void refreshStats(), STATS_INTERVAL_MS);

window.__streamaeHangUp = hangUp;
window.addEventListener("pagehide", () => {
  void hangUp();
});
window.addEventListener("beforeunload", () => {
  void hangUp();
});

render();
void window.streamae?.hostToken?.().then((value) => {
  if (!value) return;
  envHostToken = value;
  if (!room && !localStorage.getItem("streamae.hostToken")) render();
});
