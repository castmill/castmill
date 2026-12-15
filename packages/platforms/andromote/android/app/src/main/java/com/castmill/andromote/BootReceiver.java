package com.castmill.andromote;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** Starts the service after boot and after the app is updated. */
public class BootReceiver extends BroadcastReceiver {
  @Override
  public void onReceive(Context context, Intent intent) {
    Log.i("AndromoteBoot", "received " + (intent != null ? intent.getAction() : null));
    AndromoteService.start(context);
  }
}
