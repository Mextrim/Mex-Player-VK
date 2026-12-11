package com.mexplayer.cachecleaner;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.storage.StorageManager;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

public final class MainActivity extends Activity {
    private static final int REQUEST_CLEAR_CACHE = 41;
    private LinearLayout root;
    private LinearLayout systemActions;
    private Button grantButton;
    private Button clearAllButton;
    private TextView systemStatus;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.rgb(8, 11, 17));
        getWindow().setNavigationBarColor(Color.rgb(8, 11, 17));
        if (Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);
        buildScreen();
        refreshSystemActions();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (root != null) refreshSystemActions();
    }

    private void buildScreen() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(20), dp(28), dp(20), dp(30));
        root.setBackground(new GradientDrawable(GradientDrawable.Orientation.TL_BR,
                new int[]{Color.rgb(17, 24, 39), Color.rgb(8, 11, 17)}));
        scroll.addView(root);

        LinearLayout brand = new LinearLayout(this);
        brand.setGravity(Gravity.CENTER_VERTICAL);
        ImageView icon = new ImageView(this);
        icon.setImageResource(R.drawable.ic_cleaner);
        brand.addView(icon, new LinearLayout.LayoutParams(dp(54), dp(54)));
        LinearLayout brandText = new LinearLayout(this);
        brandText.setOrientation(LinearLayout.VERTICAL);
        brandText.setPadding(dp(13), 0, 0, 0);
        TextView title = label("Mex Cache Cleaner", 20, Color.WHITE, true);
        TextView subtitle = label("Очистка кэша Android", 12, 0xFF9BA8BC, false);
        brandText.addView(title);
        brandText.addView(subtitle);
        brand.addView(brandText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        root.addView(brand);

        TextView intro = label("Освободите место, очистив временные файлы приложений. Android покажет системное окно и попросит подтвердить очистку.", 14, 0xFFD8E1EF, false);
        intro.setLineSpacing(dp(3), 1.0f);
        intro.setPadding(0, dp(18), 0, dp(20));
        root.addView(intro);

        LinearLayout systemCard = card();
        systemCard.addView(label("Кэш приложений", 16, Color.WHITE, true));
        systemCard.addView(body("На Android 11 и новее можно вызвать системную очистку кэша приложений. Для этого Android требует отдельное разрешение; очистка выполняется только после подтверждения в системном окне."));
        systemStatus = label("", 12, 0xFF9BA8BC, false);
        systemStatus.setPadding(0, dp(10), 0, dp(8));
        systemCard.addView(systemStatus);
        systemActions = new LinearLayout(this);
        systemActions.setOrientation(LinearLayout.VERTICAL);
        grantButton = actionButton("Разрешить системную очистку", true, v -> openAllFilesAccessSettings());
        clearAllButton = actionButton("Очистить кэш приложений", true, v -> clearSystemCache());
        systemActions.addView(grantButton, matchWrap());
        systemActions.addView(clearAllButton, matchWrap());
        systemCard.addView(systemActions);
        root.addView(systemCard, cardMargins());

        LinearLayout mexCard = card();
        mexCard.addView(label("Кэш Mex Player", 16, Color.WHITE, true));
        mexCard.addView(body("Откроются настройки Android для Mex Player. Выберите «Хранилище и кэш» → «Очистить кэш». Данные аккаунта и музыка не удаляются."));
        mexCard.addView(actionButton("Открыть настройки Mex Player", false, v -> openMexPlayerSettings()), matchWrap());
        root.addView(mexCard, cardMargins());

        TextView privacy = label("Приложение не просматривает и не удаляет ваши фотографии, музыку или документы. Оно вызывает только системные экраны Android.", 11, 0xFF778399, false);
        privacy.setLineSpacing(dp(2), 1.0f);
        privacy.setPadding(dp(2), dp(8), dp(2), 0);
        root.addView(privacy);
        setContentView(scroll);
    }

    private void refreshSystemActions() {
        boolean supported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R;
        if (!supported) {
            systemStatus.setText("На этой версии Android очистка выполняется через системные настройки хранилища.");
            grantButton.setVisibility(View.GONE);
            clearAllButton.setText("Открыть настройки хранилища");
            clearAllButton.setOnClickListener(v -> openStorageSettings());
            return;
        }
        boolean allowed = Environment.isExternalStorageManager();
        systemStatus.setText(allowed
                ? "Разрешение включено. Android всё равно запросит подтверждение перед очисткой."
                : "Сначала разрешите системный доступ в настройках Android. Он нужен только для вызова системной очистки.");
        grantButton.setVisibility(allowed ? View.GONE : View.VISIBLE);
        clearAllButton.setVisibility(allowed ? View.VISIBLE : View.GONE);
    }

    private void openAllFilesAccessSettings() {
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (Exception first) {
            try { startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)); }
            catch (Exception second) { Toast.makeText(this, "Откройте настройки доступа к файлам Android вручную.", Toast.LENGTH_LONG).show(); }
        }
    }

    private void clearSystemCache() {
        try {
            startActivityForResult(new Intent(StorageManager.ACTION_CLEAR_APP_CACHE), REQUEST_CLEAR_CACHE);
        } catch (Exception e) {
            Toast.makeText(this, "Android не открыл окно очистки кэша.", Toast.LENGTH_LONG).show();
        }
    }

    private void openStorageSettings() {
        try {
            Intent intent = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N
                    ? new Intent(StorageManager.ACTION_MANAGE_STORAGE)
                    : new Intent(Settings.ACTION_INTERNAL_STORAGE_SETTINGS);
            startActivity(intent);
        } catch (Exception e) {
            try { startActivity(new Intent(Settings.ACTION_APPLICATION_SETTINGS)); }
            catch (Exception ignored) { Toast.makeText(this, "Откройте настройки хранилища Android вручную.", Toast.LENGTH_LONG).show(); }
        }
    }

    private void openMexPlayerSettings() {
        try {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:com.mexplayer.app")));
        } catch (Exception e) {
            Toast.makeText(this, "Mex Player не найден в настройках приложений.", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_CLEAR_CACHE) {
            Toast.makeText(this,
                    resultCode == RESULT_OK ? "Кэш приложений очищен." : "Очистка отменена.",
                    Toast.LENGTH_LONG).show();
        }
    }

    private LinearLayout card() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(17), dp(17), dp(17), dp(17));
        card.setBackground(roundRect(0xFF151C29, 0xFF293448, dp(19)));
        return card;
    }

    private TextView body(String text) {
        TextView view = label(text, 12, 0xFFA8B4C7, false);
        view.setLineSpacing(dp(3), 1.0f);
        view.setPadding(0, dp(8), 0, dp(13));
        return view;
    }

    private TextView label(String text, int sp, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(sp);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return view;
    }

    private Button actionButton(String text, boolean primary, View.OnClickListener listener) {
        Button button = new Button(this);
        button.setText(text);
        button.setTextSize(13);
        button.setAllCaps(false);
        button.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        button.setTextColor(Color.WHITE);
        button.setPadding(dp(12), dp(8), dp(12), dp(8));
        button.setBackground(roundRect(primary ? 0xFF387CF6 : 0xFF212B3B, primary ? 0xFF689DFF : 0xFF394860, dp(13)));
        button.setOnClickListener(listener);
        return button;
    }

    private GradientDrawable roundRect(int fill, int stroke, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(radius);
        shape.setStroke(dp(1), stroke);
        return shape;
    }

    private LinearLayout.LayoutParams matchWrap() {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(7);
        return params;
    }

    private LinearLayout.LayoutParams cardMargins() {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.bottomMargin = dp(13);
        return params;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
