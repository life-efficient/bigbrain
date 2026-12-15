import React, { useEffect, useState } from 'react';

import { ComprehensionPanel } from './comprehension.jsx';
import { DealsPanel } from './deals.jsx';
import { KeepInTouchPanel } from './keep-in-touch.jsx';
import { OutreachPanel } from './outreach.jsx';
import { OVERLAYS, overlayById } from './registry.js';
import { dashboardNavigationHref } from '../navigation.js';

const OVERLAY_STORAGE_PREFIX = 'bigbrain:overlays:';

export function OverlaysController({
  brainId,
  brainName,
  basePath,
  activeView,
  onActiveViewChange,
  onOpenPage,
  onOpenSidecar, sidecarPreview, sidecarContainer,
  onBeforeToggle,
  children,
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [enabledOverlays, setEnabledOverlays] = useState([]);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const savedOverlays = [...new Set([
      ...loadEnabledOverlays(brainId),
      ...(overlayById(activeView) ? [activeView] : []),
    ])];
    setEnabledOverlays(savedOverlays);
    setActionError('');

    async function hydrate() {
      const remoteDefinitions = OVERLAYS.filter((overlay) => overlay.dataEndpoint);
      const remoteStates = await Promise.all(remoteDefinitions.map(async (overlay) => {
        try {
          const data = await fetchJson(overlay.dataEndpoint);
          return { id: overlay.id, enabled: data?.overlay?.enabled };
        } catch {
          return { id: overlay.id, enabled: undefined };
        }
      }));
      if (cancelled) return;

      const nextOverlays = remoteStates.reduce((current, state) => {
        if (typeof state.enabled !== 'boolean') return current;
        return state.enabled
          ? [...new Set([...current, state.id])]
          : current.filter((id) => id !== state.id);
      }, savedOverlays);
      setEnabledOverlays(nextOverlays);
      saveEnabledOverlays(brainId, nextOverlays);
    }

    hydrate();
    return () => {
      cancelled = true;
    };
  }, [brainId]);

  useEffect(() => {
    function handlePointerDown(event) {
      if (!event.target.closest?.('.overlays-menu')) setMenuOpen(false);
    }

    function handleEscape(event) {
      if (event.key === 'Escape') setMenuOpen(false);
    }

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleEscape);
    };
  }, []);

  useEffect(() => {
    function handleShortcut(event) {
      if (document.querySelector('[role="dialog"], [role="listbox"], [role="menu"]')) return;
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.repeat || event.isComposing) return;
      if (isTypingTarget(event.target)) return;

      const overlay = OVERLAYS.find((candidate) => (
        candidate.shortcut.toLowerCase() === event.key.toLowerCase()
        && enabledOverlays.includes(candidate.id)
      ));
      if (!overlay) return;
      event.preventDefault();
      onActiveViewChange(overlay.id);
    }

    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [enabledOverlays, onActiveViewChange]);

  function setOverlayEnabled(overlayId, enabled) {
    const definition = overlayById(overlayId);
    if (!definition) return;

    const previous = enabledOverlays;
    const next = enabled
      ? [...new Set([...previous, overlayId])]
      : previous.filter((id) => id !== overlayId);
    setEnabledOverlays(next);
    saveEnabledOverlays(brainId, next);
    setActionError('');
    if (!enabled && activeView === overlayId) onActiveViewChange('graph');
    if (!definition.enabledEndpoint) return;

    fetchJson(definition.enabledEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }).catch((error) => {
      setEnabledOverlays(previous);
      saveEnabledOverlays(brainId, previous);
      setActionError(`${definition.label} setting failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  function openOverlay(overlayId) {
    if (!enabledOverlays.includes(overlayId)) setOverlayEnabled(overlayId, true);
    setMenuOpen(false);
    onActiveViewChange(overlayId);
  }

  const menu = (
    <div className="overlays-menu">
      <button
        type="button"
        className={`overlays-button ${menuOpen ? 'open' : ''}`}
        aria-expanded={menuOpen}
        onClick={() => {
          onBeforeToggle?.();
          setMenuOpen((value) => !value);
        }}
      >
        Overlays
        {enabledOverlays.length ? <span className="overlays-live-dot" aria-label="Overlay enabled" /> : null}
      </button>
      {menuOpen ? (
        <OverlayLauncher
          brainName={brainName}
          basePath={basePath}
          actionError={actionError}
          onOpen={openOverlay}
        />
      ) : null}
    </div>
  );

  const content = (
    <OverlayOutlet
      activeView={activeView}
      enabledOverlays={enabledOverlays}
      onOpenPage={onOpenPage}
      onOpenSidecar={onOpenSidecar} sidecarPreview={sidecarPreview} sidecarContainer={sidecarContainer}
    />
  );

  return children({ menu, content, menuOpen });
}

function OverlayLauncher({ brainName, basePath, actionError, onOpen }) {
  return (
    <div className="overlays-dropdown" role="menu" aria-label="Overlays">
      <div className="overlays-dropdown-head">
        <strong>Overlays</strong>
        <span className="meta">{brainName || 'Selected Brain'}</span>
      </div>
      {OVERLAYS.map((overlay) => (
        <a
          key={overlay.id}
          role="menuitem"
          className="overlay-launcher-item overlay-launcher-link"
          href={dashboardNavigationHref({ view: overlay.id }, basePath)}
          onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onOpen(overlay.id);
          }}
        >
          <div className="overlay-launcher-copy">
            <strong>{overlay.label}</strong>
            <span>{overlay.description}</span>
          </div>
        </a>
      ))}
      {actionError ? <div className="overlay-inline-error" role="alert">{actionError}</div> : null}
    </div>
  );
}

function OverlayOutlet({ activeView, enabledOverlays, onOpenPage, onOpenSidecar, sidecarPreview, sidecarContainer }) {
  if (!enabledOverlays.includes(activeView)) return null;
  if (activeView === 'outreach') return <OutreachPanel onOpenPage={onOpenPage} onOpenSidecar={onOpenSidecar} sidecarPreview={sidecarPreview} sidecarContainer={sidecarContainer} />;
  if (activeView === 'deals') return <DealsPanel onOpenPage={onOpenPage} />;
  if (activeView === 'keep-in-touch') return <KeepInTouchPanel onOpenPerson={onOpenPage} />;
  if (activeView === 'comprehension') return <ComprehensionPanel onOpenPage={onOpenPage} />;
  return null;
}

function loadEnabledOverlays(brainId) {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(overlayPreferenceKey(brainId))
      || window.localStorage.getItem(`bigbrain:playbooks:${brainId || 'current'}`)
      || '[]');
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function saveEnabledOverlays(brainId, overlays) {
  try {
    window.localStorage.setItem(overlayPreferenceKey(brainId), JSON.stringify(overlays));
  } catch {
    // Local storage can be unavailable; the current session still works.
  }
}

function overlayPreferenceKey(brainId) {
  return `${OVERLAY_STORAGE_PREFIX}${brainId || 'current'}`;
}

function isTypingTarget(target) {
  return target instanceof HTMLElement && (
    target.isContentEditable
    || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
  );
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `${url} failed with ${response.status}`);
  return body;
}
