package uk.kingslink.employee;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

final class GpsQueueDb extends SQLiteOpenHelper {
    GpsQueueDb(Context context) { super(context, "gps-outbox.db", null, 1); }
    @Override public void onCreate(SQLiteDatabase db) { db.execSQL("CREATE TABLE points(uuid TEXT PRIMARY KEY,json TEXT NOT NULL,captured_at INTEGER NOT NULL)"); }
    @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {}
    void put(String uuid, JSONObject point, long capturedAt) {
        ContentValues v = new ContentValues(); v.put("uuid", uuid); v.put("json", point.toString()); v.put("captured_at", capturedAt);
        getWritableDatabase().insertWithOnConflict("points", null, v, SQLiteDatabase.CONFLICT_REPLACE);
    }
    List<JSONObject> first(int limit) {
        ArrayList<JSONObject> out = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query("points", new String[]{"json"}, null, null, null, null, "captured_at", String.valueOf(limit))) {
            while (c.moveToNext()) try { out.add(new JSONObject(c.getString(0))); } catch (Exception ignored) {}
        }
        return out;
    }
    void delete(JSONArray ids) {
        SQLiteDatabase db = getWritableDatabase(); db.beginTransaction();
        try { for (int i=0;i<ids.length();i++) db.delete("points", "uuid=?", new String[]{ids.optString(i)}); db.setTransactionSuccessful(); }
        finally { db.endTransaction(); }
    }
}
