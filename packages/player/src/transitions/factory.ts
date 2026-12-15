import { CrossFade } from './crossfade';
import { Cube } from './cube';
import { SideScroll } from './side-scroll';
import { Flip } from './flip';
import { SweepRight } from './sweep-right';

export interface JsonTransition {
  uri: string;
  opts?: { duration: number; ease?: string };
}

export const fromJSON = (json: JsonTransition) => {
  // TODO: only allow trusted uris
  if (json.uri.startsWith('https://')) {
    // const ExternalTransition = await import(/* @vite-ignore */ `./${json.uri}`);
    // return new ExternalTransition(json.opts);
  } else {
    switch (json.uri) {
      case 'transition://crossfade':
        return new CrossFade(json.opts);
      case 'transition://side-scroll':
        return new SideScroll(json.opts);
      case 'transition://sweep-right':
        return new SweepRight(json.opts);
      case 'transition://flip':
        return new Flip(json.opts);
      case 'transition://cube':
        return new Cube(json.opts);
    }
  }
};
