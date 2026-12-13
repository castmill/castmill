/**
 * jsdom has no layout. Gives the items of the first scroller under `root`
 * offsets (on the elements themselves, whichever window created them) so the
 * first item's duplicate lies `loop()` pixels after it on either axis. Waits
 * for the items to render and returns the scroller's content element.
 */
export async function stubScrollerLayout(
  root: ParentNode,
  loop: () => number
): Promise<HTMLElement> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const content = root.querySelector('[data-component="scroller"]')
      ?.firstElementChild as HTMLElement | null;
    if (content?.children.length) {
      Array.from(content.children).forEach((item, index) => {
        for (const key of ['offsetLeft', 'offsetTop']) {
          Object.defineProperty(item, key, {
            configurable: true,
            get: () => (index * 2 * loop()) / content.children.length,
          });
        }
      });
      return content;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('The scroller did not render its items');
}
