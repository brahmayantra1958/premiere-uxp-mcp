export function clearChildren(element: HTMLElement): void {
  while (element.firstChild) {
    if (typeof element.removeChild === "function") {
      element.removeChild(element.firstChild as ChildNode);
    } else if (typeof (element.firstChild as { remove?: () => void }).remove === "function") {
      (element.firstChild as { remove: () => void }).remove();
    } else {
      break;
    }
  }
}

export function setSvgMarkup(element: HTMLElement, svgMarkup: string): void {
  if ("innerHTML" in element) {
    element.innerHTML = svgMarkup;
  }
}

export const PANEL_SVGS = {
  codex: '<svg class="uxp-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2.5 20 7.2 20 16.8 12 21.5 4 16.8 4 7.2"></polygon><circle cx="12" cy="12" r="2.5"></circle></svg>',
  claude: '<svg class="uxp-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"></path></svg>',
  gemini: '<svg class="uxp-svg uxp-svg--fill" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M12 2.5c.9 4.9 4.6 8.6 9.5 9.5-4.9.9-8.6 4.6-9.5 9.5-.9-4.9-4.6-8.6-9.5-9.5 4.9-.9 8.6-4.6 9.5-9.5z"></path></svg>',
  other: '<svg class="uxp-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="6" width="16" height="12" rx="3"></rect><circle cx="9.5" cy="12" r="1.2"></circle><circle cx="14.5" cy="12" r="1.2"></circle></svg>',
  video: '<svg class="uxp-svg" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="14" height="14" rx="2"></rect><polygon points="17 10 21 7.5 21 16.5 17 14"></polygon></svg>',
  audio: '<svg class="uxp-svg" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10v4"></path></svg>',
  caption: '<svg class="uxp-svg" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"></rect><path d="M10 10.2a2.2 2.2 0 1 0 0 3.6M16.5 10.2a2.2 2.2 0 1 0 0 3.6"></path></svg>',
  play: '<svg class="uxp-svg uxp-svg--fill" viewBox="0 0 24 24" width="9" height="9" aria-hidden="true"><polygon points="6 4 20 12 6 20"></polygon></svg>',
  jumpSeq: '<svg class="uxp-svg" viewBox="0 0 24 24" width="10" height="10" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7"></path><polyline points="9 7 17 7 17 15"></polyline></svg>',
  pass: '<svg class="uxp-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4.5 12.5 9.5 17.5 19.5 6.5"></polyline></svg>',
  completed: '<svg class="uxp-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4.5 12.5 9.5 17.5 19.5 6.5"></polyline></svg>',
  running: '<svg class="uxp-svg uxp-spin" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9"></path></svg>',
  partial: '<svg class="uxp-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 3.5a8.5 8.5 0 0 1 0 17z"></path></svg>',
  unverified: '<svg class="uxp-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5L2.5 20.5h19z"></path><path d="M12 10v4.5M12 17.5v.1"></path></svg>',
  unsupported: '<svg class="uxp-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M6.2 6.2l11.6 11.6"></path></svg>',
  failed: '<svg class="uxp-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7.5v5.2M12 16.3v.1"></path></svg>',
  cancelled: '<svg class="uxp-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"></path></svg>',
  follow: '<svg class="uxp-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="6"></circle><circle cx="12" cy="12" r="1.6"></circle><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"></path></svg>',
  tree: '<svg class="uxp-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M5 6h14M9 12h10M9 18h10M5 6v12"></path></svg>',
  gear: '<svg class="uxp-svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"></path></svg>',
  sweep: '<svg class="uxp-svg" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1.2 13a2 2 0 0 0 2 1.8h5.6a2 2 0 0 0 2-1.8L18 6"></path></svg>',
  refresh: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 4 20 10 14 10"></polyline><path d="M20 10a8 8 0 1 0 2 5.3"></path></svg>',
  wrench: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4l-5.3 5.3a1.5 1.5 0 0 0 2.1 2.1l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2.1-2.1z"></path></svg>',
  copy: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2"></rect><path d="M15.5 8.5V6A1.5 1.5 0 0 0 14 4.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"></path></svg>',
  opPlace: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"></rect><path d="M12 9v6M9 12h6"></path></svg>',
  opCut: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="6" r="2.3"></circle><circle cx="6" cy="18" r="2.3"></circle><path d="M20 4L8.2 15.8M14.5 14.5L20 20"></path></svg>',
  opColor: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8"></circle><path d="M12 4a8 8 0 0 1 0 16"></path></svg>',
  opAudio: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.5 8.5a5 5 0 0 1 0 7"></path></svg>',
  opCaption: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>',
  opDefault: '<svg class="uxp-svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke-width="2" stroke-linecap="round" aria-hidden="true"><polyline points="5 7.5 9.5 12 5 16.5"></polyline><path d="M12 17h7"></path></svg>',
} as const;

export function operationIconKey(command: string): keyof typeof PANEL_SVGS {
  if (/split|trim|ripple|remove_clips|cut/i.test(command)) return "opCut";
  if (/caption|srt|speech|transcript/i.test(command)) return "opCaption";
  if (/audio|voiceover|music/i.test(command)) return "opAudio";
  if (/color|lumetri|grade|effect|mask|transform|scale|transition/i.test(command)) return "opColor";
  if (/place|clone|insert|import|create|duplicate/i.test(command)) return "opPlace";
  return "opDefault";
}

const TICKS_PER_SECOND = 254_016_000_000n;

/** Converts Premiere ticks + frame timebase into SMPTE `HH:MM:SS:FF`. */
export function formatSmpteTimecode(ticks?: string, seconds?: number, frameTicks?: string): string {
  const pad2 = (n: number): string => String(Math.max(0, n)).padStart(2, "0");
  try {
    if (ticks && /^\d+$/.test(ticks)) {
      const tickVal = BigInt(ticks);
      const fb = frameTicks && /^\d+$/.test(frameTicks) && BigInt(frameTicks) > 0n
        ? BigInt(frameTicks)
        : 10_584_000_000n; // 24 fps default
      const nominalFps = Math.max(1, Math.round(Number(TICKS_PER_SECOND) / Number(fb)));
      const totalFrames = Number((tickVal + fb / 2n) / fb);
      const ff = totalFrames % nominalFps;
      const totalSeconds = Math.floor(totalFrames / nominalFps);
      const ss = totalSeconds % 60;
      const mm = Math.floor(totalSeconds / 60) % 60;
      const hh = Math.floor(totalSeconds / 3600);
      return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
    }
  } catch {
    /* Fall back to decimal seconds below. */
  }
  const safeSec = Number.isFinite(seconds) && (seconds ?? 0) >= 0 ? Number(seconds) : 0;
  const totalFrames = Math.round(safeSec * 24);
  const ff = totalFrames % 24;
  const totalSeconds = Math.floor(totalFrames / 24);
  return `${pad2(Math.floor(totalSeconds / 3600))}:${pad2(Math.floor(totalSeconds / 60) % 60)}:${pad2(totalSeconds % 60)}:${pad2(ff)}`;
}
