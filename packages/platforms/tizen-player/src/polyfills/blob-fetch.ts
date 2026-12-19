const nativeFetch = window.fetch;

// Chrome 47 has fetch, but cannot fetch blob URLs used by the resource cache.
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const request =
    typeof Request !== 'undefined' && input instanceof Request
      ? input
      : undefined;
  const url = request ? request.url : String(input);
  const method = init?.method ?? request?.method ?? 'GET';
  if (!url.startsWith('blob:') || method.toUpperCase() !== 'GET') {
    return nativeFetch.call(window, input, init);
  }

  return new Promise<Response>((resolve, reject) => {
    const signal = init?.signal ?? request?.signal;
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    xhr.onload = () => {
      cleanup();
      if (xhr.status !== 0 && (xhr.status < 200 || xhr.status >= 300)) {
        reject(new TypeError('Network request failed'));
        return;
      }
      resolve(new Response(xhr.response));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new TypeError('Network request failed'));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new TypeError('Network request timed out'));
    };
    try {
      xhr.open('GET', url);
      xhr.responseType = 'blob';
      signal?.addEventListener('abort', abort);
      xhr.send();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
};
