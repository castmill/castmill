import { onMount } from 'solid-js';
import { Device } from '../classes';

export function PlayerComponent(props: { device: Device }) {
  let playerElement: HTMLDivElement | undefined;
  let logElement: HTMLDivElement | undefined;

  onMount(() => {
    const start = async () => {
      await props.device.syncSchedule();

      // Check if player is off due to timer
      const isOff = await props.device.isTimerOffAtStartup();
      if (isOff) {
        // Signal that device is ready (just in standby) so the progress bar hides
        props.device.emit('ready', {
          id: props.device.id,
          name: props.device.name,
        });
        // Start timer monitoring so the ON timer can trigger a reload
        props.device.startTimerMonitoring();
      } else {
        await props.device.start(playerElement!, logElement!);
      }
    };

    void start().catch((error: unknown) =>
      props.device.reportStartupError(error)
    );
  });

  return (
    <>
      <div
        ref={playerElement}
        style={{
          width: '100%',
          height: '100%',
          background: 'black',
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: 0,
          right: 0,
        }}
      ></div>
      <div
        ref={logElement}
        style="display: none; background-color: white; color: black; width: 40%; height: 40%; overflow-y: scroll;"
      ></div>
    </>
  );
}
