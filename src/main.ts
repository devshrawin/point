import './pwa';
import './style.css';
import { mountApp } from './ui/app';
import { toast } from './ui/toast';

window.addEventListener('error', (e) => toast(`Error: ${e.message}`, 'error'));
window.addEventListener('unhandledrejection', (e) =>
  toast(`Error: ${e.reason instanceof Error ? e.reason.message : String(e.reason)}`, 'error'),
);

mountApp(document.getElementById('app')!);
