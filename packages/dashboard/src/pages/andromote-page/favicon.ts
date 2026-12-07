/**
 * Points the document's favicon at `href` and returns a function that
 * restores the previous icon(s).
 */
export const replaceFavicon = (href: string, doc: Document = document) => {
  const links = Array.from(
    doc.head.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')
  );
  if (links.length === 0) {
    const link = doc.createElement('link');
    link.rel = 'icon';
    link.type = 'image/png';
    link.href = href;
    doc.head.appendChild(link);
    return () => link.remove();
  }
  const previous = links.map((link) => ({
    link,
    href: link.getAttribute('href'),
    type: link.getAttribute('type'),
  }));
  for (const link of links) {
    link.type = 'image/png';
    link.href = href;
  }
  return () => {
    for (const { link, href: oldHref, type } of previous) {
      if (oldHref === null) link.removeAttribute('href');
      else link.setAttribute('href', oldHref);
      if (type === null) link.removeAttribute('type');
      else link.setAttribute('type', type);
    }
  };
};
