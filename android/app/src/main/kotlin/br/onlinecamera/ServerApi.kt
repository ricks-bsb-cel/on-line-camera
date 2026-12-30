package br.onlinecamera

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

class ServerException(val status: Int, message: String) : IOException(message)

/** Conversa com o servidor no Cloudflare. */
class ServerApi(private val prefs: Prefs) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        // Cada verificação acorda o rádio do celular; mais frequente que isso gasta bateria na espera.
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    private fun request(path: String) = Request.Builder()
        .url("${prefs.server}/api/owner/$path")
        .header("Authorization", "Bearer ${prefs.key}")

    suspend fun post(path: String, body: JSONObject = JSONObject()): JSONObject = withContext(Dispatchers.IO) {
        val req = request(path).post(body.toString().toRequestBody("application/json".toMediaType())).build()
        http.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw ServerException(res.code, res.explain())
            JSONObject(res.body!!.string())
        }
    }

    suspend fun publish(sdp: String, tracks: List<Pair<String, String>>): Pair<String, String> {
        val list = JSONArray(tracks.map { (mid, kind) -> JSONObject().put("mid", mid).put("kind", kind) })
        val res = post("publish", JSONObject().put("sdp", sdp).put("tracks", list))
        return res.getString("sessionId") to res.getString("sdp")
    }

    fun open(onMessage: (JSONObject) -> Unit, onClosed: (ServerException?) -> Unit): WebSocket =
        http.newWebSocket(request("ws").build(), object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text != "pong") runCatching { JSONObject(text) }.onSuccess(onMessage)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onClosed(null)

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Journal.add("Servidor: ${response?.code ?: t.javaClass.simpleName} ${t.message.orEmpty()}")
                onClosed(response?.let { ServerException(it.code, it.explain()) })
            }
        })

    private fun Response.explain(): String {
        val text = runCatching { body?.string() }.getOrNull().orEmpty()
        return runCatching { JSONObject(text).getString("error") }.getOrNull()
            ?: "O endereço respondeu $code. Confira se é o do seu servidor."
    }
}
