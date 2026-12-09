import { A } from '@solidjs/router';
import { Button, SectionCard } from '@castmill/ui-common';
import { For } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import {
  FiArrowRight,
  FiCalendar,
  FiImage,
  FiMonitor,
  FiPlayCircle,
} from 'solid-icons/fi';
import { store, setStore } from '../../store/store';
import { useI18n } from '../../i18n';
import { addonAllowedForRole } from '../../utils/addon-access';
import styles from './home-page.module.scss';

const shortcuts = [
  { resource: 'medias', mount: 'sidepanel.content.medias', icon: FiImage },
  {
    resource: 'playlists',
    mount: 'sidepanel.content.playlists',
    icon: FiPlayCircle,
  },
  { resource: 'devices', mount: 'sidepanel.devices', icon: FiMonitor },
  { resource: 'channels', mount: undefined, icon: FiCalendar },
] as const;

const HomePage = () => {
  const { t } = useI18n();
  const orgPath = () => `/org/${store.organizations.selectedId}`;
  const availableShortcuts = () =>
    shortcuts.flatMap<(typeof shortcuts)[number] & { path: string }>(
      (shortcut) => {
        if (!shortcut.mount) return [{ ...shortcut, path: '/channels' }];
        const addon = store.addons.find(
          (addon) => addon.mount_point === shortcut.mount
        );
        return addon?.mount_path &&
          addonAllowedForRole(addon, store.permissions?.role)
          ? [{ ...shortcut, path: addon.mount_path.replace(/\/\*.*$/, '') }]
          : [];
      }
    );

  return (
    <div class={styles.home}>
      <header class={styles.hero}>
        <p class={styles.organization}>{store.organizations.selectedName}</p>
        <h1>{t('dashboard.home.welcome')}</h1>
        <p class={styles.intro}>{t('dashboard.home.description')}</p>
      </header>

      <section aria-labelledby="home-shortcuts">
        <h2 id="home-shortcuts">{t('dashboard.home.quickLinks')}</h2>
        <div class={styles.shortcuts}>
          <For each={availableShortcuts()}>
            {(shortcut) => (
              <A href={`${orgPath()}${shortcut.path}`} class={styles.shortcut}>
                <span class={styles.icon} aria-hidden="true">
                  <Dynamic component={shortcut.icon} />
                </span>
                <span class={styles.shortcutText}>
                  <strong>{t(`sidebar.${shortcut.resource}`)}</strong>
                  <span>{t(`pageDescriptions.${shortcut.resource}`)}</span>
                </span>
                <FiArrowRight class={styles.arrow} aria-hidden="true" />
              </A>
            )}
          </For>
        </div>
      </section>

      <div class={styles.panels}>
        <SectionCard
          title={t('topbar.gettingStarted')}
          description={t('dashboard.home.guideDescription')}
          class={styles.panel}
        >
          <Button
            label={t('dashboard.home.startTour')}
            color="primary"
            onClick={() => {
              setStore('onboarding', 'highlightGuideButton', false);
              setStore('onboarding', 'showTour', true);
            }}
          />
        </SectionCard>
        <SectionCard title={t('dashboard.home.tools')} class={styles.panel}>
          <nav class={styles.tools} aria-label={t('dashboard.home.tools')}>
            <A href={`${orgPath()}/search`}>{t('common.search')}</A>
            <A href={`${orgPath()}/teams`}>{t('sidebar.teams')}</A>
            <A href={`${orgPath()}/usage`}>{t('sidebar.usage')}</A>
          </nav>
        </SectionCard>
      </div>
    </div>
  );
};

export default HomePage;
