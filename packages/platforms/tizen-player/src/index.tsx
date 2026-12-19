import './index.css';
import './polyfills/blob-fetch';
import { render } from 'solid-js/web';
import { PlayerFrame } from './components/player-frame';

const root = document.getElementById('root');
if (root) {
  render(() => <PlayerFrame />, root);
  document.getElementById('tizen-boot')?.remove();
}
