import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlaybackEvidence } from './history-evidence';

describe('rendered item evidence', () => {
  let playback: PlaybackEvidence;
  let item: HTMLElement;

  beforeEach(() => {
    playback = new PlaybackEvidence();
    playback.transition('starting');
    item = document.createElement('div');
    document.body.appendChild(item);
  });

  afterEach(() => item.remove());

  const sample = () => {
    playback.itemProgress(item);
    return playback.observe();
  };

  it.each([
    ['https://localhost/_capacitor_file_/data/files/cache/photo.jpg', 'c'],
    ['local://castmill-cache/photo.jpg', 'c'],
    ['local:///Users/example/castmill-cache/photo.jpg', 'c'],
    ['local://photo.jpg', 'c'],
    ['local:///', 'p'],
    ['http://127.0.0.1:8000/castmill-cache/photo.jpg', 'c'],
    ['https://localhost/_capacitor_file_/', 'p'],
    ['https://localhost/_capacitor_file_other/photo.jpg', 'p'],
    ['https://localhost.example/_capacitor_file_/photo.jpg', 'p'],
    ['https://localhost:9000/_capacitor_file_/photo.jpg', 'p'],
    ['http://localhost/_capacitor_file_/photo.jpg', 'p'],
    ['https://cdn.example/castmill-cache/photo.jpg', 'p'],
    ['https://cdn.example/local://photo.jpg', 'p'],
  ])('classifies a ready image at %s as %s', (source, expected) => {
    const image = document.createElement('div');
    image.dataset.component = 'image';
    image.dataset.imageReady = 'true';
    image.style.backgroundImage = `url("${source}")`;
    item.appendChild(image);
    expect(sample()).toBe(expected);
  });

  it('requires a rendered QR code and visible SVG', () => {
    item.innerHTML = '<div data-component="qr-code"></div><svg></svg>';
    expect(sample()).toBe('s');
    const qr = item.firstElementChild!;
    qr.innerHTML = '<svg style="opacity:0"><path d="M0 0h1"/></svg>';
    expect(sample()).toBe('s');
    qr.querySelector('svg')!.style.opacity = '1';
    expect(sample()).toBe('p');
    expect(playback.observe()).toBe('s');
  });

  it('consumes only item evidence, preserving playlist progress for the checkpoint', () => {
    const layer = document.createElement('div');
    layer.innerHTML =
      '<div data-component="image" data-image-ready="true" style="background-image:url(blob:photo)"></div>';
    item.innerHTML = '<div data-component="text">Message</div>';
    playback.tick(1);
    playback.tick(2);
    playback.itemProgress(item);
    expect(playback.consumeItemEvidence()).toBe('p');
    expect(playback.consumeItemEvidence()).toBeUndefined();
    expect(playback.observe(layer)).toBe('c');
    expect(playback.observe(layer)).toBe('s');
  });

  it('preserves playlist progress when an item yields no evidence', () => {
    const layer = document.createElement('div');
    layer.innerHTML =
      '<div data-component="image" data-image-ready="true" style="background-image:url(blob:photo)"></div>';
    item.innerHTML = '<div data-component="text"> </div>';
    playback.tick(1);
    playback.tick(2);
    playback.itemProgress(item);
    expect(playback.consumeItemEvidence()).toBeUndefined();
    expect(playback.observe(layer)).toBe('c');
  });

  it('preserves visible-item baselines when consuming item evidence', () => {
    const layer = document.createElement('div');
    layer.innerHTML =
      '<div data-layer><div data-component="image" data-image-ready="true" style="background-image:url(blob:first)"></div></div>';
    expect(playback.observe(layer)).toBe('s');
    layer.innerHTML =
      '<div data-layer><div data-component="image" data-image-ready="true" style="background-image:url(blob:second)"></div></div>';
    item.innerHTML = '<div data-component="text">Message</div>';
    playback.itemProgress(item);
    expect(playback.consumeItemEvidence()).toBe('p');
    expect(playback.observe(layer)).toBe('c');
  });

  it('keeps unverified web navigation unknown unless explicitly blocked', () => {
    item.innerHTML = '<div data-component="web" role="alert">Invalid</div>';
    expect(playback.observe(item, true)).toBe('s');
    const frame = document.createElement('iframe');
    frame.dataset.component = 'web';
    frame.src = 'https://example.org/';
    item.appendChild(frame);
    // Older renderers mark even failed cross-origin loads ready.
    frame.dataset.webReady = 'true';
    playback.itemProgress(item);
    expect(playback.observe(item)).toBe('u');
    expect(playback.observe(item, true)).toBe('s');
  });
});
