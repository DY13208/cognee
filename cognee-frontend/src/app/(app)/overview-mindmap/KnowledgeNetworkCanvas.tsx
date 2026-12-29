"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import Link from "next/link";
import { buildKnowledgeGraph, type GraphSource, type KnowledgeGraph3D } from "./graphLayout";
import NodeDetail from "./NodeDetail";
import { detectQuality, KnowledgeNetworkEngine, SHOT_NAMES, type EngineHud } from "./KnowledgeNetworkEngine";

interface KnowledgeNetworkCanvasProps {
  source: GraphSource;
  imported: boolean;
  error: string | null;
  onImport: (file: File) => void;
  onRestore: () => void;
}

const CHROME_IDLE_MS = 3200;
const BURSTS_KEY = "cognee.overview.bursts";

/** Storage can be blocked; the switch then simply starts on every time. */
function readBursts(): boolean {
  try {
    return window.localStorage.getItem(BURSTS_KEY) !== "off";
  } catch {
    return true;
  }
}

function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true">
      {children}
    </svg>
  );
}

export default function KnowledgeNetworkCanvas({
  source, imported, error, onImport, onRestore,
}: KnowledgeNetworkCanvasProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<KnowledgeNetworkEngine | null>(null);
  const [quality] = useState(detectQuality);
  const [failed, setFailed] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [full, setFull] = useState(false);
  const [bursts, setBursts] = useState(readBursts);
  const [opened, setOpened] = useState<{ graph: KnowledgeGraph3D; node: number } | null>(null);
  const [hud, setHud] = useState<EngineHud>({ cruise: true, autoCruise: true, shot: 0 });

  const graph = useMemo(() => buildKnowledgeGraph(source, quality), [source, quality]);
  const graphRef = useRef(graph);

  useEffect(() => {
    const canvas = canvasRef.current;
    const labels = labelsRef.current;
    if (!canvas || !labels) return;
    let engine: KnowledgeNetworkEngine;
    try {
      engine = new KnowledgeNetworkEngine({
        canvas,
        labels,
        graph: graphRef.current,
        quality,
        onHud: (next) => setHud((prev) =>
          prev.cruise === next.cruise && prev.autoCruise === next.autoCruise && prev.shot === next.shot ? prev : next),
        onSelect: (node) => setOpened(node >= 0 ? { graph: graphRef.current, node } : null),
        onProgress: (progress) => railRef.current?.style.setProperty("--p", progress.toFixed(4)),
      });
    } catch (cause) {
      console.error("Knowledge network could not start", cause);
      setFailed(true);
      return;
    }
    engineRef.current = engine;
    engine.start();
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [quality]);

  useEffect(() => {
    graphRef.current = graph;
    engineRef.current?.setGraph(graph);
  }, [graph]);

  // Declared after the engine effect, so a remembered "off" reaches a freshly created engine too.
  useEffect(() => {
    engineRef.current?.setBursts(bursts);
    try {
      window.localStorage.setItem(BURSTS_KEY, bursts ? "on" : "off");
    } catch {
      // The choice then lasts until the page is closed.
    }
  }, [bursts, quality]);

  const toggleCruise = useCallback(() => {
    engineRef.current?.setAutoCruise(!hud.cruise);
  }, [hud.cruise]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void rootRef.current?.requestFullscreen?.().catch(() => {});
  }, []);

  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement !== null && document.fullscreenElement === rootRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // The controls belong to the visitor's hand: they leave when it rests.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let timer = 0;
    const wake = () => {
      setChrome(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setChrome(false), CHROME_IDLE_MS);
    };
    wake();
    root.addEventListener("pointermove", wake);
    root.addEventListener("pointerdown", wake);
    root.addEventListener("focusin", wake);
    window.addEventListener("keydown", wake);
    return () => {
      window.clearTimeout(timer);
      root.removeEventListener("pointermove", wake);
      root.removeEventListener("pointerdown", wake);
      root.removeEventListener("focusin", wake);
      window.removeEventListener("keydown", wake);
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      // The page shares the window with the top bar and dialogs: never steal their typing.
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable], [role=dialog]")) return;
      if (event.key === "Escape") engineRef.current?.closeNode();
      else if (event.key === "f" || event.key === "F") toggleFullscreen();
      else if (event.key >= "1" && event.key <= String(SHOT_NAMES.length)) engineRef.current?.jumpToShot(Number(event.key) - 1);
      else if (event.key === " " && !(event.target instanceof HTMLElement && event.target.closest("button, a"))) {
        event.preventDefault();
        toggleCruise();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleCruise, toggleFullscreen]);

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file) onImport(file);
  };

  // A node belongs to the graph it was opened in; after an import that graph is gone.
  const node = opened && opened.graph === graph ? opened.node : -1;

  return (
    <div
      ref={rootRef}
      className="omm-root"
      data-chrome={chrome || error || node >= 0 ? "on" : "off"}
      data-full={full}
      onDragOver={(event) => event.preventDefault()}
      onDrop={onDrop}
    >
      <canvas ref={canvasRef} className="omm-canvas" aria-label={`${source.title}：三维知识网络`} onDoubleClick={toggleFullscreen} />
      <div ref={labelsRef} className="omm-labels" aria-hidden="true" />

      {node >= 0 && (
        <NodeDetail
          graph={graph}
          node={node}
          onFocus={(next) => engineRef.current?.focus(next)}
          onClose={() => engineRef.current?.closeNode()}
        />
      )}

      {failed ? (
        <p className="omm-failed">
          这台设备的浏览器无法启动 WebGL 2。请开启硬件加速，或换用新版 Chrome、Edge、Safari。
          <Link href="/datasets">打开脑库</Link>
        </p>
      ) : (
        <div className="omm-chrome">
          <div className="omm-identity">
            <h1>{source.title}</h1>
          </div>

          <div ref={railRef} className="omm-rail" data-cruise={hud.cruise} role="group" aria-label="镜头">
            <p aria-live="off">{hud.cruise ? SHOT_NAMES[hud.shot] : "手动视角"}</p>
            <div>
              {SHOT_NAMES.map((name, index) => (
                <button
                  key={name}
                  type="button"
                  aria-label={name}
                  aria-current={hud.cruise && hud.shot === index}
                  data-past={hud.cruise && index < hud.shot}
                  onClick={() => engineRef.current?.jumpToShot(index)}
                />
              ))}
            </div>
          </div>

          <nav className="omm-actions" aria-label="页面操作">
            <button type="button" aria-pressed={hud.cruise} onClick={toggleCruise}>
              <Glyph>{hud.cruise ? <path d="M5.5 3.5v9M10.5 3.5v9" /> : <path d="M5 3.2v9.6L12.6 8z" />}</Glyph>
              {hud.cruise ? "停止巡航" : "自动巡航"}
            </button>
            <button type="button" onClick={() => setBursts((on) => !on)}>
              <Glyph>
                <path d="M8 2v2.6M8 11.4V14M2 8h2.6M11.4 8H14M3.8 3.8l1.8 1.8M10.4 10.4l1.8 1.8M12.2 3.8l-1.8 1.8M5.6 10.4l-1.8 1.8" />
                {bursts && <path d="M2.4 13.6 13.6 2.4" />}
              </Glyph>
              {bursts ? "停止发射" : "开启发射"}
            </button>
            {imported && (
              <button type="button" onClick={onRestore}>
                <Glyph><path d="M3 8a5 5 0 1 0 1.6-3.7M3 2.6v2.6h2.6" /></Glyph>
                还原数据
              </button>
            )}
            <button type="button" className="omm-fullscreen" onClick={toggleFullscreen}>
              <Glyph><path d="M2.8 6V2.8H6M10 2.8h3.2V6M13.2 10v3.2H10M6 13.2H2.8V10" /></Glyph>
              {full ? "退出全屏" : "全屏"}
            </button>
          </nav>
        </div>
      )}

      {error && <p className="omm-error" role="alert">{error}</p>}
    </div>
  );
}
