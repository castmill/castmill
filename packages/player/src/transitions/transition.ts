import { Observable } from 'rxjs';
import { Layer } from '../layer';

export interface TransitionOptions {
  duration?: number;
  ease?: string;
}

export abstract class Transition {
  duration: number = 1000;
  ease?: string;

  abstract init(src: Layer, dst: Layer): void;
  abstract reset(): void;
  abstract run(time: number): Observable<'transition:end'>;
  abstract seek(offset: number): void;

  constructor(opts?: TransitionOptions) {
    if (opts) {
      this.duration = opts.duration ?? this.duration;
      this.ease = opts.ease;
    }
  }
}
