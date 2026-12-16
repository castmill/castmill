/** @jsxImportSource solid-js */

import {
  Component,
  JSX,
  onMount,
  onCleanup,
  createSignal,
  createEffect,
  mergeProps,
} from 'solid-js';
import { Portal } from 'solid-js/web';
import { BsCheckLg, BsArrowRepeat, BsArrowLeft } from 'solid-icons/bs';
import { VsClose } from 'solid-icons/vs';
import { IconButton } from '../icon-button/icon-button';
import { Button } from '../button/button';
import { useVisualViewportBox } from '../../hooks/useVisualViewportBox';

import styles from './modal.module.scss';

export interface ModalRef {
  close: () => Promise<void>;
}
interface ModalProps {
  onClose: () => void;
  children: JSX.Element;
  title: string;
  description: string;
  successMessage?: string;
  errorMessage?: string;
  loading?: boolean;
  autoCloseDelay?: number;
  showRetryButton?: boolean;
  contentClass?: string;
  /** Accessible name and tooltip of the header close/back button. */
  closeLabel?: string;
  /**
   * 'back' shows a leading back arrow instead of a trailing close button,
   * for full-screen layers that feel like a drill-in on small screens.
   */
  closeVariant?: 'close' | 'back';
  /**
   * Called when the user tries to close the modal (close button, Escape or
   * overlay click). Return false to keep it open, e.g. to confirm discarding
   * changes. Programmatic `ref.close()` bypasses this check.
   */
  onCloseRequest?: () => boolean | void;

  ref?: (ref: ModalRef) => void;
}

const animationDuration = 300;
let modalStack: string[] = [];

function isTopModal(modalId: string) {
  return modalStack[modalStack.length - 1] === modalId;
}

function removeModal(modalId: string) {
  modalStack = modalStack.filter((id) => id !== modalId);
}

interface AnimatedSizeWrapperProps {
  children: any;
}

export const AnimatedSizeWrapper: Component<AnimatedSizeWrapperProps> = (
  props
) => {
  // Store the “current displayed” width/height
  const [size, setSize] = createSignal({ width: 'auto', height: 'auto' });

  let contentRef: HTMLDivElement | undefined;
  let resizeObserver: ResizeObserver | null = null;

  onMount(() => {
    // Create the ResizeObserver
    let prevEventTimestamp = 0;
    resizeObserver = new ResizeObserver((entries) => {
      if (prevEventTimestamp + 250 > Date.now()) {
        return;
      }

      prevEventTimestamp = Date.now();
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        // Update the signal with the newly observed size
        setSize({ width: `${width}px`, height: `${height}px` });
        break;
      }
    });

    // Start observing the content div
    if (contentRef) {
      resizeObserver.observe(contentRef);
    }
  });

  // Clean up when component unmounts
  onCleanup(() => {
    if (contentRef && resizeObserver) {
      resizeObserver.unobserve(contentRef);
    }
    resizeObserver?.disconnect();
    resizeObserver = null;
  });

  return (
    <div
      style={{
        /* Animate from old -> new dimensions */
        width: '100%',
        height: '100%',
        transition: 'width 0.3s ease, height 0.3s ease',
      }}
    >
      {/* The actual content whose size is being observed. It must not clip
          or scroll itself: the modal body is the scroll container, which
          also lets `data-modal-actions` rows stick to its bottom. */}
      <div
        style="display: flow-root; width: 100%; height: 100%;"
        ref={contentRef}
      >
        {props.children}
      </div>
    </div>
  );
};
export const Modal: Component<ModalProps> = (props) => {
  const modalId = Math.random().toString(36).substring(7);

  props = mergeProps(
    {
      showRetryButton: false,
      closeLabel: 'Close',
      closeVariant: 'close' as const,
    },
    props
  );

  const viewportBox = useVisualViewportBox();
  const [isLoading, setIsLoading] = createSignal(props.loading || false);

  const [isVisible, setIsVisible] = createSignal(false);
  const [isActive, setIsActive] = createSignal(false);
  let isClosing = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const closeModal = () => {
    if (isClosing) {
      return;
    }

    isClosing = true;

    // First, trigger the transition
    setIsActive(false);

    // Then, after the transition duration, hide the modal completely
    closeTimer = setTimeout(() => {
      closeTimer = undefined;
      setIsVisible(false);
      props.onClose();
      removeModal(modalId);
    }, animationDuration); // This should match the CSS transition duration
  };

  const requestClose = () => {
    if (props.onCloseRequest?.() === false) return;
    closeModal();
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && isTopModal(modalId)) {
      event.stopPropagation();
      requestClose();
    }
  };

  const closeModalOnOverlayClick = (event: MouseEvent) => {
    if (event.target === event.currentTarget) {
      requestClose();
    }
  };

  onMount(() => {
    setIsVisible(true);
    setTimeout(() => {
      setIsActive(true); // Activates transitions after the portal content is in the DOM
    }, 0); // A minimal delay

    modalStack.push(modalId);
    document.addEventListener('keydown', handleKeyDown, true);
  });

  // The parent removed the modal (or its owner was disposed): it is already
  // closed, so never call onClose. A late, stale onClose would otherwise close
  // a dialog the parent opened since with the same state.
  onCleanup(() => {
    isClosing = true;
    clearTimeout(closeTimer);
    document.removeEventListener('keydown', handleKeyDown, true);
    removeModal(modalId);
  });

  // Automatically close the modal after a success message, if specified
  createEffect(() => {
    if (props.successMessage && props.autoCloseDelay) {
      const timer = setTimeout(props.onClose, props.autoCloseDelay);
      return () => clearTimeout(timer);
    }
  });

  const contentClasses = () => {
    const classes = `${styles.modalContent} ${isActive() ? styles.active : ''}`;
    if (props.contentClass) {
      return `${classes} ${props.contentClass}`;
    }
    return classes;
  };

  const ref = {
    close: async () => {
      closeModal();
    },
  };

  if (props.ref) {
    props.ref(ref); // Assign the methods to the ref passed from the parent
  }

  return (
    <Portal mount={document.body}>
      <div
        data-testid="modal-overlay"
        data-modal-overlay
        class={`${styles.modalOverlay} ${isActive() ? styles.active : ''}`}
        style={viewportBox()}
        onClick={closeModalOnOverlayClick}
      >
        <div class={contentClasses()} onClick={(e) => e.stopPropagation()}>
          <div
            class={styles.modalHeader}
            classList={{ [styles.withBack]: props.closeVariant === 'back' }}
          >
            {props.closeVariant === 'back' && (
              <span class={styles.backButton}>
                <IconButton
                  icon={BsArrowLeft}
                  onClick={requestClose}
                  color="ghost"
                  title={props.closeLabel}
                />
              </span>
            )}
            <div class={styles.title}>
              <h2>{props.title}</h2>
              <h3>{props.description}</h3>
            </div>
            {props.closeVariant !== 'back' && (
              <IconButton
                icon={VsClose}
                onClick={requestClose}
                color="ghost"
                title={props.closeLabel}
              />
            )}
          </div>
          {props.successMessage && (
            <div class={styles.modalSuccess}>{props.successMessage}</div>
          )}
          {props.errorMessage && (
            <div class={styles.modalError}>{props.errorMessage}</div>
          )}
          <div class={styles.modalBody}>
            {/* Instead of showing children directly, wrap them: */}
            <AnimatedSizeWrapper>{props.children}</AnimatedSizeWrapper>
          </div>
          {isLoading() && <div class={styles.modalLoading}>Loading...</div>}
          <div class={styles.modalFooter}>
            {props.successMessage && (
              <Button icon={BsCheckLg} label="Close" onClick={closeModal} />
            )}
            {props.errorMessage && props.showRetryButton && (
              <Button
                icon={BsArrowRepeat}
                label="Retry"
                onClick={() => location.reload()}
              />
            )}
          </div>
        </div>
      </div>
    </Portal>
  );
};
