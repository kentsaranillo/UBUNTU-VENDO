package uk.kingslink.employee;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final int PERMISSIONS = 610;
    private WebView web;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        requestGpsPermissions();
        web = new WebView(this);
        setContentView(web);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setGeolocationEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        // Preserve offline records between launches, but discard the WebView HTTP
        // cache once after an APK upgrade so an old portal shell cannot keep failing
        // the mandatory version handshake.
        android.content.SharedPreferences release = getSharedPreferences("release", MODE_PRIVATE);
        if (release.getInt("version_code", 0) != BuildConfig.VERSION_CODE) {
            web.clearCache(true);
            release.edit().putInt("version_code", BuildConfig.VERSION_CODE).apply();
        }
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.addJavascriptInterface(new GpsBridge(this), "KingslinkGPS");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                Uri uri = request.getUrl();
                if ("kingslink.uk".equalsIgnoreCase(uri.getHost())) return false;
                startActivity(new Intent(Intent.ACTION_VIEW, uri)); return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                callback.invoke(origin, origin.startsWith("https://kingslink.uk"), false);
            }
        });
        web.loadUrl(BuildConfig.PORTAL_URL + "?native=" + BuildConfig.EMPLOYEE_APP_VERSION);
    }

    private void requestGpsPermissions() {
        java.util.ArrayList<String> needed = new java.util.ArrayList<>();
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) needed.add(Manifest.permission.ACCESS_FINE_LOCATION);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) needed.add(Manifest.permission.POST_NOTIFICATIONS);
        if (!needed.isEmpty()) requestPermissions(needed.toArray(new String[0]), PERMISSIONS);
        else requestBackgroundLocation();
    }

    private void requestBackgroundLocation() {
        if (Build.VERSION.SDK_INT >= 29 && checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            && checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[]{Manifest.permission.ACCESS_BACKGROUND_LOCATION}, PERMISSIONS + 1);
    }
    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == PERMISSIONS) requestBackgroundLocation();
    }

    @Override public void onBackPressed() { if (web != null && web.canGoBack()) web.goBack(); else super.onBackPressed(); }

    public static final class GpsBridge {
        private final Context context;
        GpsBridge(Context context) { this.context = context; }

        @JavascriptInterface public void startTracking(String json) {
            try {
                JSONObject config = new JSONObject(json == null ? "{}" : json);
                Intent intent = new Intent(context, TrackingService.class).setAction(TrackingService.START);
                intent.putExtra("required", config.optBoolean("required", true));
                intent.putExtra("device_id", config.optString("deviceId", ""));
                intent.putExtra("heartbeat", Math.max(15, config.optInt("heartbeatSeconds", 60)));
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent); else context.startService(intent);
            } catch (Exception ignored) {}
        }
        @JavascriptInterface public void stopTracking() {
            context.startService(new Intent(context, TrackingService.class).setAction(TrackingService.STOP));
        }
        @JavascriptInterface public void openBatterySettings() {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + context.getPackageName())); i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); context.startActivity(i);
        }
        @JavascriptInterface public boolean isBatteryOptimizationIgnored() {
            android.os.PowerManager pm=(android.os.PowerManager)context.getSystemService(Context.POWER_SERVICE);
            return pm!=null&&pm.isIgnoringBatteryOptimizations(context.getPackageName());
        }
    }
}
