import styles from './pincode.module.scss';

export function PincodeComponent(props: {
  pincode: string;
  /** A registration QR code is shown next to the pincode. */
  qrCode?: boolean;
}) {
  return (
    <div class={styles.pincodeSection}>
      <div class={styles.pincodeLabel}>Your Registration Code</div>
      <div class={styles.pincode}>
        {props.pincode ? props.pincode : 'Loading pincode...'}
      </div>
      <div class={styles.instructions}>
        {props.qrCode
          ? 'Enter this code on the Castmill dashboard to register your device, or scan the QR code with your mobile device.'
          : 'Enter this code on the Castmill dashboard to register your device.'}
      </div>
    </div>
  );
}
