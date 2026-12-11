package uk.kingslink.employee;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.*;
import android.webkit.CookieManager;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.*;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

public class TrackingService extends Service implements LocationListener {
    static final String START="gps.start", STOP="gps.stop";
    private static final String CHANNEL="kingslink_gps";
    private LocationManager locations; private GpsQueueDb queue; private Handler handler;
    private int heartbeatSeconds=60; private String deviceId="";
    private final Runnable flush = new Runnable(){@Override public void run(){flushQueue();handler.postDelayed(this,30000);}};

    @Override public void onCreate(){super.onCreate();queue=new GpsQueueDb(this);handler=new Handler(Looper.getMainLooper());createChannel();}
    @Override public int onStartCommand(Intent intent,int flags,int startId){
        if(intent!=null&&STOP.equals(intent.getAction())){stopTracking();return START_NOT_STICKY;}
        if(intent!=null){heartbeatSeconds=Math.max(15,intent.getIntExtra("heartbeat",60));deviceId=intent.getStringExtra("device_id");}
        if(deviceId==null||deviceId.isEmpty())deviceId=getSharedPreferences("gps",MODE_PRIVATE).getString("device_id","");
        if(deviceId.isEmpty()){deviceId=UUID.randomUUID().toString();getSharedPreferences("gps",MODE_PRIVATE).edit().putString("device_id",deviceId).apply();}
        getSharedPreferences("gps",MODE_PRIVATE).edit().putBoolean("enabled",true).putString("device_id",deviceId).apply();
        startForeground(61,notification("GPS tracking active"));startLocations();handler.removeCallbacks(flush);handler.post(flush);return START_STICKY;
    }
    private void createChannel(){if(Build.VERSION.SDK_INT>=26){NotificationChannel c=new NotificationChannel(CHANNEL,"Field GPS tracking",NotificationManager.IMPORTANCE_LOW);c.setDescription("Required live location for KINGSLINK dispatch");getSystemService(NotificationManager.class).createNotificationChannel(c);}}
    private Notification notification(String text){Intent open=new Intent(this,MainActivity.class);PendingIntent pi=PendingIntent.getActivity(this,0,open,PendingIntent.FLAG_IMMUTABLE|PendingIntent.FLAG_UPDATE_CURRENT);return new Notification.Builder(this,CHANNEL).setContentTitle("KINGSLINK Field").setContentText(text).setSmallIcon(android.R.drawable.ic_menu_mylocation).setOngoing(true).setContentIntent(pi).build();}
    private void startLocations(){
        if(checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)!=PackageManager.PERMISSION_GRANTED){stopSelf();return;}
        locations=(LocationManager)getSystemService(LOCATION_SERVICE);long ms=heartbeatSeconds*1000L;
        try{locations.requestLocationUpdates(LocationManager.GPS_PROVIDER,ms,5f,this);}catch(Exception ignored){}
        try{locations.requestLocationUpdates(LocationManager.NETWORK_PROVIDER,ms,10f,this);}catch(Exception ignored){}
    }
    @Override public void onLocationChanged(Location l){
        try{
            String uuid=UUID.randomUUID().toString();JSONObject p=new JSONObject();p.put("point_uuid",uuid);p.put("lat",l.getLatitude());p.put("lng",l.getLongitude());p.put("accuracy",l.hasAccuracy()?l.getAccuracy():JSONObject.NULL);p.put("speed_mps",l.hasSpeed()?l.getSpeed():JSONObject.NULL);p.put("heading_deg",l.hasBearing()?l.getBearing():JSONObject.NULL);p.put("altitude_m",l.hasAltitude()?l.getAltitude():JSONObject.NULL);p.put("captured_at",Instant.ofEpochMilli(l.getTime()).toString());p.put("device_id",deviceId);p.put("platform","android-native");p.put("source","android-native");p.put("permission_state","granted");p.put("battery_pct",battery());p.put("battery_optimized",batteryOptimized());p.put("mocked",Build.VERSION.SDK_INT>=31?l.isMock():l.isFromMockProvider());queue.put(uuid,p,l.getTime());flushQueue();
        }catch(Exception ignored){}
    }
    private int battery(){Intent i=registerReceiver(null,new IntentFilter(Intent.ACTION_BATTERY_CHANGED));if(i==null)return -1;int level=i.getIntExtra(BatteryManager.EXTRA_LEVEL,-1),scale=i.getIntExtra(BatteryManager.EXTRA_SCALE,-1);return level<0||scale<=0?-1:Math.round(level*100f/scale);}
    private boolean batteryOptimized(){PowerManager pm=(PowerManager)getSystemService(POWER_SERVICE);return pm!=null&&!pm.isIgnoringBatteryOptimizations(getPackageName());}
    private void flushQueue(){new Thread(()->{
        try{if(!policyRequiresTracking()){stopTracking();return;}List<JSONObject> rows=queue.first(500);if(rows.isEmpty())return;JSONArray pts=new JSONArray(),ids=new JSONArray();for(JSONObject p:rows){pts.put(p);ids.put(p.optString("point_uuid"));}JSONObject body=new JSONObject().put("points",pts);if(post("/api/employee-portal/locations/batch",body))queue.delete(ids);}
        catch(Exception ignored){}
    },"gps-upload").start();}
    private boolean policyRequiresTracking()throws Exception{
        URL base=new URL(BuildConfig.PORTAL_URL),url=new URL(base.getProtocol()+"://"+base.getHost()+"/api/employee-portal/gps/policy");HttpURLConnection c=(HttpURLConnection)url.openConnection();c.setConnectTimeout(10000);c.setReadTimeout(12000);c.setRequestProperty("X-Employee-App-Version",BuildConfig.EMPLOYEE_APP_VERSION);c.setRequestProperty("X-Device-ID",deviceId);c.setRequestProperty("X-Device-Platform","android-native");String cookie=CookieManager.getInstance().getCookie(base.getProtocol()+"://"+base.getHost());if(cookie!=null)c.setRequestProperty("Cookie",cookie);int status=c.getResponseCode();if(status==401||status==426){c.disconnect();return false;}if(status<200||status>=300){c.disconnect();return true;}StringBuilder text=new StringBuilder();try(BufferedReader in=new BufferedReader(new InputStreamReader(c.getInputStream(),StandardCharsets.UTF_8))){String line;while((line=in.readLine())!=null)text.append(line);}c.disconnect();return new JSONObject(text.toString()).optBoolean("tracking_required",true);
    }
    private boolean post(String path,JSONObject body)throws Exception{
        URL base=new URL(BuildConfig.PORTAL_URL),url=new URL(base.getProtocol()+"://"+base.getHost()+path);HttpURLConnection c=(HttpURLConnection)url.openConnection();c.setConnectTimeout(12000);c.setReadTimeout(15000);c.setRequestMethod("POST");c.setDoOutput(true);c.setRequestProperty("Content-Type","application/json");c.setRequestProperty("X-Employee-App-Version",BuildConfig.EMPLOYEE_APP_VERSION);c.setRequestProperty("X-Device-ID",deviceId);c.setRequestProperty("X-Device-Platform","android-native");c.setRequestProperty("X-GPS-Source","android-native");String cookie=CookieManager.getInstance().getCookie(base.getProtocol()+"://"+base.getHost());if(cookie!=null)c.setRequestProperty("Cookie",cookie);try(OutputStream out=c.getOutputStream()){out.write(body.toString().getBytes(StandardCharsets.UTF_8));}int status=c.getResponseCode();c.disconnect();if(status==401||status==426)stopTracking();return status>=200&&status<300;}
    private void stopTracking(){getSharedPreferences("gps",MODE_PRIVATE).edit().putBoolean("enabled",false).apply();handler.removeCallbacks(flush);if(locations!=null)try{locations.removeUpdates(this);}catch(Exception ignored){}stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();}
    @Override public void onDestroy(){handler.removeCallbacks(flush);if(locations!=null)try{locations.removeUpdates(this);}catch(Exception ignored){}super.onDestroy();}
    @Override public android.os.IBinder onBind(Intent intent){return null;}
}
