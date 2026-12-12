import { JSX } from 'solid-js/jsx-runtime';
import { TemplateComponentType } from '..';
import { ComponentAnimation } from '../widgets/template/animation';

export interface JsonWidgetTemplate {
  type: TemplateComponentType;
  name: string;
  fontScale?: boolean;
  /**
   * Milliseconds into the item that a preview shows while parked at its start
   * (e.g. after the entrance animations). Playback still starts at 0, and
   * devices ignore it.
   */
  previewTime?: number;
  opts: any;
  style?: JSX.CSSProperties;
  animations?: ComponentAnimation[];
}
