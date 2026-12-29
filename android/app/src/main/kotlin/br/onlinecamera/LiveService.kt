package br.onlinecamera

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/** Mantém a transmissão, ou a espera por ela, viva com a tela apagada ou outro app na frente. */
class LiveService : Service() {
    private var wake: PowerManager.WakeLock? = null
    private var types = -1

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            PAUSE -> App.studio.pause()
            LEAVE -> App.studio.setRemote(false)
            else -> show()
        }
        return START_NOT_STICKY
    }

    private fun show() {
        val wanted = wantedTypes()
        // Já em primeiro plano e com os mesmos usos: troca só o texto, o que o Android aceita com a tela apagada.
        if (running === this && wanted == types) {
            return getSystemService(NotificationManager::class.java).notify(LIVE_ID, notification())
        }
        try {
            if (Build.VERSION.SDK_INT >= 30) startForeground(LIVE_ID, notification(), wanted) else startForeground(LIVE_ID, notification())
            types = wanted
            running = this
        } catch (e: Exception) {
            Journal.add("Serviço: ${e.message}")
            if (running !== this) stopSelf()
            return
        }
        if (wake == null) {
            @Suppress("WakelockTimeout") // Solto em onDestroy; a espera pode durar dias.
            wake = getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "onlinecamera:live").apply { acquire() }
        }
        App.studio.serviceChanged()
    }

    private fun wantedTypes(): Int {
        if (Build.VERSION.SDK_INT < 30) return 0
        var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        }
        if (App.studio.prefs.phoneCamera && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        }
        return type
    }

    override fun onDestroy() {
        if (running === this) running = null
        wake?.takeIf { it.isHeld }?.release()
        wake = null
        App.studio.serviceChanged()
    }

    private fun notification(): Notification {
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel("live", "Transmissão no ar", NotificationManager.IMPORTANCE_LOW),
        )
        val live = App.studio.state.value.live != Live.OFF
        val action = PendingIntent.getService(
            this, if (live) 1 else 2, Intent(this, LiveService::class.java).setAction(if (live) PAUSE else LEAVE), PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, "live")
            .setSmallIcon(R.drawable.ic_live)
            .setContentTitle(if (live) "Você está ao vivo" else "Câmera em espera")
            .setContentText(if (live) "Toque para abrir." else "O administrador pode ligar a transmissão.")
            .setContentIntent(open(this))
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, if (live) "Pausar" else "Sair da espera", action).build())
            .build()
    }

    companion object {
        private const val PAUSE = "pause"
        private const val LEAVE = "leave"
        private const val LIVE_ID = 1
        private const val REMOTE_ID = 2

        /** Preenchido só enquanto o serviço está mesmo em primeiro plano. */
        private var running: LiveService? = null
        val active get() = running != null

        fun start(c: Context) {
            running?.let { return it.show() }
            runCatching { c.startForegroundService(Intent(c, LiveService::class.java)) }
                .onFailure { Journal.add("Serviço: ${it.message}") }
        }

        fun stop(c: Context) { c.stopService(Intent(c, LiveService::class.java)) }

        private fun open(c: Context) =
            PendingIntent.getActivity(c, 0, Intent(c, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)

        /** Quem está com o celular precisa saber que ele começou a filmar. */
        fun warnRemote(c: Context) {
            val nm = c.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel("remote", "Transmissão ligada de longe", NotificationManager.IMPORTANCE_HIGH))
            nm.notify(
                REMOTE_ID,
                Notification.Builder(c, "remote").setSmallIcon(R.drawable.ic_live).setAutoCancel(true)
                    .setContentTitle("Este celular está ao vivo")
                    .setContentText("O administrador ligou a transmissão.")
                    .setContentIntent(open(c)).build(),
            )
        }
    }
}
