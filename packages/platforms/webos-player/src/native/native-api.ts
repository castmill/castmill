import {
  promisify,
  promisifyNoOpt,
  promisifyNoRet,
  promisifyNoOptNoRet,
} from './promisify';
import { scapRequest } from './request';

const scapDeviceInfo = new DeviceInfo();
const scapUtility = new Utility();
const scapSignage = new Signage();
const scapPower = new Power();
const scapConfig = new Configuration();
const scapStorage = new Storage();
const scapTime = new Time();

export const deviceInfo = {
  getPlatformInfo: promisifyNoOpt(
    scapDeviceInfo.getPlatformInfo.bind(scapDeviceInfo)
  ),
  getNetworkMacInfo: promisifyNoOpt(
    scapDeviceInfo.getNetworkMacInfo.bind(scapDeviceInfo)
  ),
  getNetworkInfo: promisifyNoOpt(
    scapDeviceInfo.getNetworkInfo.bind(scapDeviceInfo)
  ),
  // Not declared by every SCAP version; feature-detect before use.
  setNetworkInfo: scapDeviceInfo.setNetworkInfo
    ? promisifyNoRet(scapDeviceInfo.setNetworkInfo.bind(scapDeviceInfo))
    : undefined,
  // SCAP 1.2+/1.3+; these calls can stall on some firmware, so they time out.
  getSystemUsageInfo: scapDeviceInfo.getSystemUsageInfo
    ? (options: SystemUsageOptions) =>
        scapRequest<SystemUsageInfo>('system usage', (resolve, reject) =>
          scapDeviceInfo.getSystemUsageInfo!(resolve, reject, options)
        )
    : undefined,
  getWifiList: scapDeviceInfo.getWifiList
    ? () =>
        scapRequest<WifiList>('Wi-Fi list', (resolve, reject) =>
          scapDeviceInfo.getWifiList!(resolve, reject)
        )
    : undefined,
};

export const utility = {
  createToast: promisifyNoRet(scapUtility.createToast.bind(scapUtility)),
};

export const signage = {
  registerSystemMonitor: promisifyNoRet(
    scapSignage.registerSystemMonitor.bind(scapSignage)
  ),
  unregisterSystemMonitor: promisifyNoOptNoRet(
    scapSignage.unregisterSystemMonitor.bind(scapSignage)
  ),
  setPowerSaveMode: promisifyNoRet(
    scapSignage.setPowerSaveMode.bind(scapSignage)
  ),
};

export const time = {
  // webos >= 4, scap 1.7
  clearAllOnOffTimers: scapTime.clearAllOnOffTimers
    ? promisifyNoOptNoRet(scapTime.clearAllOnOffTimers.bind(scapTime))
    : undefined,
  reserveOnOffTimer: scapTime.reserveOnOffTimer
    ? promisifyNoRet(scapTime.reserveOnOffTimer.bind(scapTime))
    : undefined,
};

export const power = {
  executePowerCommand: promisifyNoRet(
    scapPower.executePowerCommand.bind(scapPower)
  ),
  getOnTimerList: promisifyNoOpt(scapPower.getOnTimerList.bind(scapPower)),
  getOffTimerList: promisifyNoOpt(scapPower.getOffTimerList.bind(scapPower)),

  // webos < 4, scap 1.5
  enableAllOnTimer: scapPower.enableAllOnTimer
    ? promisifyNoRet(scapPower.enableAllOnTimer.bind(scapPower))
    : undefined,
  enableAllOffTimer: scapPower.enableAllOffTimer
    ? promisifyNoRet(scapPower.enableAllOffTimer.bind(scapPower))
    : undefined,
  addOnTimer: scapPower.addOnTimer
    ? promisifyNoRet(scapPower.addOnTimer.bind(scapPower))
    : undefined,
  addOffTimer: scapPower.addOffTimer
    ? promisifyNoRet(scapPower.addOffTimer.bind(scapPower))
    : undefined,
};

export const configuration = {
  restartApplication: promisifyNoOptNoRet(
    scapConfig.restartApplication.bind(scapConfig)
  ),
  getServerProperty: promisifyNoOpt(
    scapConfig.getServerProperty.bind(scapConfig)
  ),
  setServerProperty: promisifyNoRet(
    scapConfig.setServerProperty.bind(scapConfig)
  ),
  getTimeZone: promisifyNoOpt(scapConfig.getTimeZone.bind(scapConfig)),
  clearCache: () =>
    scapRequest<void>('clear cache', (resolve, reject) =>
      scapConfig.clearCache(() => resolve(), reject)
    ),
};

export const storage = {
  upgradeApplication: promisifyNoRet(
    scapStorage.upgradeApplication.bind(scapStorage)
  ),
  downloadFirmware: promisifyNoRet(
    scapStorage.downloadFirmware.bind(scapStorage)
  ),
  upgradeFirmware: promisifyNoOptNoRet(
    scapStorage.upgradeFirmware.bind(scapStorage)
  ),
  getFirmwareUpgradeStatus: promisifyNoOpt(
    scapStorage.getFirmwareUpgradeStatus.bind(scapStorage)
  ),
  changeLogoImage: promisifyNoRet(
    scapStorage.changeLogoImage.bind(scapStorage)
  ),
  writeFile: promisify(scapStorage.writeFile.bind(scapStorage)),
  readFile: promisify(scapStorage.readFile.bind(scapStorage)),
  moveFile: promisifyNoRet(scapStorage.moveFile.bind(scapStorage)),
  removeFile: promisifyNoRet(scapStorage.removeFile.bind(scapStorage)),
  statFile: promisify(scapStorage.statFile.bind(scapStorage)),
  copyFile: promisifyNoRet(scapStorage.copyFile.bind(scapStorage)),
  fsync: promisifyNoRet(scapStorage.fsync.bind(scapStorage)),
  mkdir: promisifyNoRet(scapStorage.mkdir.bind(scapStorage)),
  exists: promisify(scapStorage.exists.bind(scapStorage)),
  listFiles: promisify(scapStorage.listFiles.bind(scapStorage)),
  getStorageInfo: promisifyNoOpt(scapStorage.getStorageInfo.bind(scapStorage)),
};
