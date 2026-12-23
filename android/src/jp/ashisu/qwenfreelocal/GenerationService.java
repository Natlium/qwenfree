package jp.ashisu.qwenfreelocal;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

/** 生成中だけ動くフォアグラウンドサービス。バックグラウンドでもWebViewの生成を止めないため。 */
public class GenerationService extends Service {
    public static final String CHANNEL_ID = "qwenfree-generation";
    public static final String CHANNEL_DONE = "qwenfree-done";
    private static final int NOTIFY_ID = 2001;

    public static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel gen = new NotificationChannel(
                CHANNEL_ID, "生成中", NotificationManager.IMPORTANCE_LOW);
        gen.setDescription("AIが回答を生成している間表示されます");
        nm.createNotificationChannel(gen);
        NotificationChannel done = new NotificationChannel(
                CHANNEL_DONE, "回答完了", NotificationManager.IMPORTANCE_DEFAULT);
        done.setDescription("AIの回答が届いたときに通知します");
        nm.createNotificationChannel(done);
    }

    public static void notifyDone(Context ctx, String title, String body) {
        ensureChannels(ctx);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        Intent open = new Intent(ctx, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            b = new Notification.Builder(ctx, CHANNEL_DONE);
        } else {
            b = new Notification.Builder(ctx);
        }
        b.setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setContentIntent(pi)
                .setAutoCancel(true);
        try {
            nm.notify(2002, b.build());
        } catch (SecurityException ignored) {
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannels(this);
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            b = new Notification.Builder(this, CHANNEL_ID);
        } else {
            b = new Notification.Builder(this);
        }
        Notification n = b.setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("QwenFree ~Local")
                .setContentText("回答を生成しています…")
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
        startForeground(NOTIFY_ID, n);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
