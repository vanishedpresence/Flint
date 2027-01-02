import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorScreen } from './components/ErrorScreen';
import './index.css';

function installNativeAppLockdown() {
  if (typeof window === 'undefined') return;

  window.addEventListener(
    'contextmenu',
    (e) => {
      e.preventDefault();
    },
    { capture: true },
  );

  window.addEventListener(
    'keydown',
    (e) => {
      const key = e.key.toLowerCase();
      const ctrlOrMeta = e.ctrlKey || e.metaKey;

      // Block Print (Ctrl+P), Save (Ctrl+S), View Source (Ctrl+U), Find (Ctrl+F / Ctrl+G),
      // Reload (Ctrl+R / F5), Find Again (F3), Caret Browsing (F7), DevTools (F12 / Ctrl+Shift+I/J/C/K)
      if (
        e.key === 'F12' ||
        e.key === 'F5' ||
        e.key === 'F3' ||
        e.key === 'F7' ||
        (ctrlOrMeta && ['p', 's', 'u', 'f', 'g', 'r'].includes(key)) ||
        (ctrlOrMeta && e.shiftKey && ['i', 'j', 'c', 'k', 'r', 'p'].includes(key)) ||
        (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))
      ) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // Block Backspace browser history navigation when focus is outside inputs
      if (e.key === 'Backspace') {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        const editable = tag === 'input' || tag === 'textarea' || Boolean(target?.isContentEditable);
        if (!editable) {
          e.preventDefault();
        }
      }
    },
    { capture: true },
  );

  // Prevent accidentally dropping a file onto the window and navigating away
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  // Block native print hooks
  window.addEventListener('beforeprint', (e) => {
    e.preventDefault();
  });
  try {
    Object.defineProperty(window, 'print', {
      value: () => {},
      configurable: false,
      writable: false,
    });
  } catch {
    // Ignore if browser locks window.print descriptor
  }
}

installNativeAppLockdown();

createRoot(document.getElementById('root')!).render(
  <ErrorScreen>
    <App />
  </ErrorScreen>,
);
