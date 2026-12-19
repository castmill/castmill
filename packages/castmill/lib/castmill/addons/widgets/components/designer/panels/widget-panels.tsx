import { Component } from 'solid-js';
import { Tabs } from '@castmill/ui-common';
import { BsDatabase, BsGear, BsImages, BsSliders } from 'solid-icons/bs';

import { AssetsPanel } from './assets-panel';
import { OptionsPanel } from './options-panel';
import type { PanelProps } from './panel-props';
import { SamplesPanel } from './samples-panel';
import { SettingsPanel } from './settings-panel';
import './panels.scss';

/** Widget-level panels: options, sample data, assets and settings. */
export const WidgetPanels: Component<PanelProps> = (props) => (
  <div class="designer-panels">
    <Tabs
      ariaLabel={props.t('widgets.designer.panels.title')}
      tabs={[
        {
          title: () => props.t('widgets.designer.panels.options'),
          icon: BsSliders,
          content: () => <OptionsPanel {...props} />,
        },
        {
          title: () => props.t('widgets.designer.panels.samples'),
          icon: BsDatabase,
          content: () => <SamplesPanel {...props} />,
        },
        {
          title: () => props.t('widgets.designer.panels.assets'),
          icon: BsImages,
          content: () => <AssetsPanel {...props} />,
        },
        {
          title: () => props.t('widgets.designer.panels.settings'),
          icon: BsGear,
          content: () => <SettingsPanel {...props} />,
        },
      ]}
    />
  </div>
);
