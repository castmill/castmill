package com.castmill.andromote;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import com.castmill.andromote.common.Constants;

/**
 * Receives {@code com.castmill.andromote.SESSION_STATE} from the agent ({@code am broadcast} as
 * root/shell). The receiver requires {@code android.permission.DUMP}, which normal apps cannot
 * hold. The only accepted input is the boolean {@code active} extra, which shows or hides the
 * "Remote session active" badge.
 */
public class SessionStateReceiver extends BroadcastReceiver {
  @Override
  public void onReceive(Context context, Intent intent) {
    if (intent == null || !Constants.ACTION_SESSION_STATE.equals(intent.getAction())) return;
    boolean active = false;
    try {
      active = intent.getBooleanExtra(Constants.EXTRA_ACTIVE, false);
    } catch (Throwable ignored) {
      // malformed extras: treat as inactive
    }
    Intent service = new Intent(context, AndromoteService.class);
    service.setAction(AndromoteService.ACTION_SESSION_STATE);
    service.putExtra(Constants.EXTRA_ACTIVE, active);
    AndromoteService.start(context, service);
  }
}
