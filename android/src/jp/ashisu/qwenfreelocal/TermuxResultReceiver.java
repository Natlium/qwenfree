package jp.ashisu.qwenfreelocal;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * v6.10.3: Termux の RUN_COMMAND 実行結果を受け取るレシーバー。
 * exported=false で、MainActivity が発行したトークン付き PendingIntent（Termux は結果を
 * result bundle として付与して返す）からのみ受け付ける。受け取った結果は MainActivity の
 * WebView へ JSON で渡す。
 */
public class TermuxResultReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        MainActivity.handleTermuxResult(context, intent);
    }
}
