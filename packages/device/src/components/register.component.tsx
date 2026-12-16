import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import * as QRCode from 'qrcode';
import { Device } from '../classes';
import { PincodeComponent } from './pincode.component';
import styles from './register.module.scss';
import castmillLogo from '../assets/castmill-logo.png';

export function RegisterComponent(props: { device: Device; pincode: string }) {
  const [qrCodeUrl, setQrCodeUrl] = createSignal<string>('');
  const [windowWidth, setWindowWidth] = createSignal(window.innerWidth);

  // Update window width on resize to make QR code responsive
  const handleResize = () => setWindowWidth(window.innerWidth);
  window.addEventListener('resize', handleResize);
  onCleanup(() => window.removeEventListener('resize', handleResize));

  // Make QR code size responsive to screen dimensions. A memo, so the QR
  // code is redrawn only when the size changes, not on every resize event.
  const qrSize = createMemo(() => {
    if (windowWidth() < 480) return 150;
    if (windowWidth() < 768) return 180;
    return 200;
  });

  // Redrawn when the device shows a new pincode, so the QR code never links
  // to an old one.
  createEffect(() => {
    const pincode = props.pincode;
    const width = qrSize();
    // Never show the QR code of a previous pincode, while the new one is
    // drawn or if drawing it fails.
    setQrCodeUrl('');
    // Without a known dashboard for this server, a QR code would open the
    // wrong one, so only the pincode is shown.
    const dashboardUrl = props.device.getRegistrationDashboardUrl();
    if (!dashboardUrl) return;

    // Generate QR code for the registration URL with responsive sizing
    const registrationUrl = `${dashboardUrl.replace(/\/$/, '')}/?registrationCode=${encodeURIComponent(pincode)}`;
    let current = true;
    onCleanup(() => (current = false));

    QRCode.toDataURL(registrationUrl, {
      width,
      margin: 1,
      color: {
        dark: '#315aa9', // Using Castmill brand color
        light: '#ffffff',
      },
    }).then(
      (qrDataUrl) => current && setQrCodeUrl(qrDataUrl),
      (error) => console.error('Error generating QR code:', error)
    );
  });

  return (
    <div class={styles.container}>
      <div class={styles.main}>
        <header class={styles.header}>
          <div class={styles.logoArea}>
            <img src={castmillLogo} alt="Castmill" class={styles.logo} />
          </div>
          <h1 class={styles.title}>Register Your Device</h1>
          <p class={styles.subtitle}>
            Connect your device to the Castmill platform
          </p>
        </header>

        <div class={styles.content}>
          <PincodeComponent pincode={props.pincode} qrCode={!!qrCodeUrl()} />

          {qrCodeUrl() && (
            <div class={styles.qrSection}>
              <div class={styles.qrLabel}>Scan to Register</div>
              <div class={styles.qrCode}>
                <img src={qrCodeUrl()} alt="QR Code for device registration" />
              </div>
            </div>
          )}
        </div>
      </div>

      <footer class={styles.footer}>
        <div>
          © 2011-{new Date().getFullYear()} Castmill. All rights reserved.
        </div>
        <div>Digital Signage Made Simple</div>
      </footer>
    </div>
  );
}
