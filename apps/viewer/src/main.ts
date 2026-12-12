import "./styles.css";
import {
  ViewerSession,
  defaultSignalingUrl,
  normalizeRoomCode,
  type ViewerStatus,
} from "@streamae/shared";

const root = document.querySelector<HTMLDivElement>("#app");
if (!root) {
  throw new Error("#app ausente");
}
const app = root;

const HIDE_DELAY_MS = 2600;

function brandMark(): string {
  return `
    <div class="brand">
      <svg viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <rect width="32" height="32" rx="8" fill="#0e0f12"/>
        <rect x="6" y="8" width="20" height="14" rx="2" stroke="#f2c14e" stroke-width="2"/>
        <path d="M12 26h8" stroke="#f2c14e" stroke-width="2" stroke-linecap="round"/>
        <circle cx="16" cy="15" r="3" fill="#f2c14e"/>
      </svg>
      <div>
        <h1>Streamae</h1>
        <p>Assista no navegador. Sem instalar nada.</p>
      </div>
    </div>
  `;
}

function roomFromLocation(): string | null {
  const path = normalizeRoomCode(location.pathname.replace(/^\/room\//, ""));
  if (path) return path;
  const query = normalizeRoomCode(new URLSearchParams(location.search).get("room") ?? "");
  return query;
}

function renderHome(error = ""): void {
  app.innerHTML = `
    <main class="home">
      <form class="home-card" id="join-form">
        ${brandMark()}
        <label class="field">
          <span>Código da sala</span>
          <input
            id="room-code"
            name="room"
            maxlength="12"
            autocomplete="off"
            spellcheck="false"
            placeholder="ABCD-1234"
            autofocus
          />
        </label>
        <button class="primary" type="submit">Entrar</button>
        <p class="error" id="home-error">${error}</p>
      </form>
    </main>
  `;

  const form = document.querySelector<HTMLFormElement>("#join-form");
  const input = document.querySelector<HTMLInputElement>("#room-code");
  const errorEl = document.querySelector<HTMLParagraphElement>("#home-error");
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const code = normalizeRoomCode(input?.value ?? "");
    if (!code) {
      if (errorEl) errorEl.textContent = "Digite um código no formato ABCD-1234.";
      return;
    }
    history.pushState({}, "", `/room/${code}`);
    void enterRoom(code);
  });
}

function statusLabel(status: ViewerStatus, detail?: string): string {
  if (status === "connected") return "Conectado";
  if (status === "connecting") return "Conectando…";
  if (status === "reconnecting") return "Reconectando…";
  if (status === "ended") return detail || "A transmissão encerrou";
  return detail || "Não foi possível conectar";
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.min(200, Math.max(0, Math.round(value)));
}

function loadVolume(): number {
  try {
    const stored = localStorage.getItem("streamae.volume");
    if (stored == null) return 100;
    return clampVolume(Number(stored));
  } catch {
    return 100;
  }
}

async function enterRoom(room: string): Promise<void> {
  document.title = `${room} · Streamae`;
  app.innerHTML = `
    <main class="watch idle" id="watch">
      <video id="stream" autoplay playsinline></video>
      <div class="empty" id="empty">
        <div>
          <strong>Entrando na sala ${room}</strong>
          Aguardando o stream…
        </div>
      </div>
      <div class="overlay">
        <div class="chrome">
          <div class="status-dot connecting" id="status">
            <i></i>
            <span>Conectando…</span>
          </div>
          <button class="ghost" id="unmute" type="button">Ativar áudio</button>
          <label class="volume">
            <span>Volume</span>
            <input id="volume" type="range" min="0" max="200" step="1" value="100" />
            <b id="volume-value">100%</b>
          </label>
          <button class="ghost" id="fullscreen" type="button">Fullscreen</button>
        </div>
      </div>
    </main>
  `;

  const watch = document.querySelector<HTMLElement>("#watch");
  const video = document.querySelector<HTMLVideoElement>("#stream");
  const empty = document.querySelector<HTMLElement>("#empty");
  const status = document.querySelector<HTMLElement>("#status");
  const unmute = document.querySelector<HTMLButtonElement>("#unmute");
  const volumeInput = document.querySelector<HTMLInputElement>("#volume");
  const volumeValue = document.querySelector<HTMLElement>("#volume-value");
  const fullscreen = document.querySelector<HTMLButtonElement>("#fullscreen");
  if (!watch || !video || !status || !fullscreen || !unmute || !volumeInput || !volumeValue) return;

  const VOLUME_KEY = "streamae.volume";
  let volume = loadVolume();

  // O <video> fica sempre mudo e o som sai pelo Web Audio. No Chrome/Edge o
  // áudio de um stream WebRTC não passa por createMediaElementSource (o nó
  // recebe silêncio e o elemento toca direto, ignorando o ganho), então o
  // volume é aplicado num MediaStreamAudioSourceNode do mesmo stream. O stream
  // precisa continuar ligado ao <video>, senão esse nó também fica em silêncio.
  video.muted = true;
  let audioGraph: { context: AudioContext; gain: GainNode } | null = null;
  let audioSource: MediaStreamAudioSourceNode | null = null;
  let audioTrack: MediaStreamTrack | null = null;

  const applyVolume = () => {
    volumeInput.value = String(volume);
    volumeValue.textContent = `${volume}%`;
    if (audioGraph) audioGraph.gain.gain.value = volume / 100;
  };

  const syncAudioSource = () => {
    if (!audioGraph) return;
    const stream = video.srcObject instanceof MediaStream ? video.srcObject : null;
    const track = stream?.getAudioTracks()[0] ?? null;
    if (track === audioTrack) return;
    audioSource?.disconnect();
    audioSource = null;
    audioTrack = track;
    if (stream && track) {
      audioSource = audioGraph.context.createMediaStreamSource(stream);
      audioSource.connect(audioGraph.gain);
    }
  };

  const syncUnmute = () => {
    const blocked = audioGraph?.context.state !== "running";
    if (unmute.hidden === !blocked) return;
    unmute.hidden = !blocked;
    showControls(blocked);
  };

  const enableAudio = () => {
    if (!audioGraph) {
      const context = new AudioContext();
      const gain = context.createGain();
      gain.connect(context.destination);
      context.addEventListener("statechange", syncUnmute);
      audioGraph = { context, gain };
    }
    applyVolume();
    syncAudioSource();
    void video.play().catch(() => undefined);
    // Sem gesto do usuário o resume() fica pendente; "Ativar áudio" ou qualquer
    // clique na página libera, e o statechange esconde o botão.
    if (audioGraph.context.state !== "running") {
      void audioGraph.context.resume().catch(() => undefined);
    }
    syncUnmute();
  };

  applyVolume();

  let hideTimer = 0;
  const showControls = (persist = false) => {
    watch.classList.add("controls-visible");
    window.clearTimeout(hideTimer);
    if (!persist) {
      hideTimer = window.setTimeout(() => {
        watch.classList.remove("controls-visible");
      }, HIDE_DELAY_MS);
    }
  };

  watch.addEventListener("mousemove", () => showControls());
  watch.addEventListener("click", () => {
    enableAudio();
    showControls();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key.toLowerCase() === "f") {
      void toggleFullscreen(watch);
    }
  });
  unmute.addEventListener("click", (event) => {
    event.stopPropagation();
    enableAudio();
  });
  volumeInput.addEventListener("pointerdown", (event) => event.stopPropagation());
  volumeInput.addEventListener("click", (event) => event.stopPropagation());
  volumeInput.addEventListener("input", () => {
    volume = clampVolume(Number(volumeInput.value));
    try {
      localStorage.setItem(VOLUME_KEY, String(volume));
    } catch {
      // private mode
    }
    applyVolume();
    enableAudio();
  });
  fullscreen.addEventListener("click", (event) => {
    event.stopPropagation();
    void toggleFullscreen(watch);
  });

  const session = new ViewerSession();
  await session.join(defaultSignalingUrl(), room, {
    onStatus: (value, detail) => {
      status.className = `status-dot ${value}`;
      status.querySelector("span")!.textContent = statusLabel(value, detail);
      if (value !== "connected") {
        watch.classList.add("idle");
        showControls(true);
      } else {
        watch.classList.remove("idle");
        showControls();
      }
    },
    onStream: (stream) => {
      video.srcObject = stream;
      empty?.remove();
      enableAudio();
    },
    onError: (message) => {
      if (empty) {
        empty.innerHTML = `<div><strong>Não foi possível entrar</strong>${message}</div>`;
      }
    },
  });
}

async function toggleFullscreen(root: HTMLElement): Promise<void> {
  if (document.fullscreenElement) {
    await document.exitFullscreen();
    return;
  }
  await root.requestFullscreen();
}

function boot(): void {
  const room = roomFromLocation();
  if (room) {
    void enterRoom(room);
    return;
  }
  renderHome();
}

window.addEventListener("popstate", () => boot());
boot();
