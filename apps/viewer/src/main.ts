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
  const fullscreen = document.querySelector<HTMLButtonElement>("#fullscreen");
  if (!watch || !video || !status || !fullscreen || !unmute) return;

  const enableAudio = async () => {
    video.muted = false;
    video.volume = 1;
    try {
      await video.play();
      unmute.hidden = true;
    } catch {
      unmute.hidden = false;
      showControls(true);
    }
  };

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
    void enableAudio();
    showControls();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key.toLowerCase() === "f") {
      void toggleFullscreen(watch);
    }
  });
  unmute.addEventListener("click", (event) => {
    event.stopPropagation();
    void enableAudio();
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
      void enableAudio();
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
