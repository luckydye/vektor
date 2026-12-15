package de.vektor.app;

import android.content.Context;
import android.text.InputType;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;

/**
 * The soft keyboard's target for GPUI's text inputs: gpui-android calls `gpuiShowKeyboard`,
 * `gpuiHideKeyboard` and `gpuiResetComposition` on the activity, which hands them here, and every
 * keyboard update goes back through `VektorActivity.ime` (`host::ime_event`). Kinds: 0 composing,
 * 1 commit, 2 delete around the caret in UTF-16 units, 3 the same in code points, 5 the user hid
 * the keyboard. The view draws nothing; it lives in a 1 px panel above the native surface, which
 * NativeActivity's own window cannot host an input connection for.
 */
final class InputProxy extends View {
    private final InputMethodManager keyboard;
    /** GPUI's IME session; updates from older ones are dropped on the native side. */
    private long session;
    private int inputType = InputType.TYPE_CLASS_TEXT;
    /** The composing text the keyboard set last, which `finishComposingText` commits. */
    private String composing = "";

    InputProxy(Context context) {
        super(context);
        keyboard = context.getSystemService(InputMethodManager.class);
        setFocusable(true);
        setFocusableInTouchMode(true);
    }

    /** `kind` is gpui-android's `KeyboardType`, in declaration order. */
    void show(int kind, long session) {
        this.session = session;
        composing = "";
        inputType = inputType(kind);
        requestFocus();
        keyboard.restartInput(this);
        keyboard.showSoftInput(this, 0);
    }

    void hide(long session) {
        this.session = session;
        composing = "";
        keyboard.hideSoftInputFromWindow(getWindowToken(), 0);
    }

    void resetComposition(long session) {
        this.session = session;
        composing = "";
        keyboard.restartInput(this);
    }

    private static int inputType(int kind) {
        int text = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
        switch (kind) {
            case 0: return text;
            case 1: return text | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS;
            case 2: return InputType.TYPE_CLASS_PHONE;
            case 3: return InputType.TYPE_CLASS_NUMBER;
            case 4: return text | InputType.TYPE_TEXT_VARIATION_URI;
            case 5: return InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL;
            default: throw new IllegalArgumentException("unknown keyboard type " + kind);
        }
    }

    private void send(int kind, String text, int start, int end) {
        VektorActivity.ime(session, kind, text, start, end);
    }

    private void commit(String text) {
        composing = "";
        send(1, text, 0, 0);
    }

    @Override
    public boolean onCheckIsTextEditor() {
        return true;
    }

    @Override
    public InputConnection onCreateInputConnection(EditorInfo info) {
        info.inputType = inputType;
        info.imeOptions = EditorInfo.IME_ACTION_GO
                | EditorInfo.IME_FLAG_NO_FULLSCREEN
                | EditorInfo.IME_FLAG_NO_EXTRACT_UI;
        return new BaseInputConnection(this, false) {
            @Override
            public boolean setComposingText(CharSequence text, int newCursorPosition) {
                composing = text.toString();
                send(0, composing, composing.length(), composing.length());
                return true;
            }

            @Override
            public boolean finishComposingText() {
                if (!composing.isEmpty()) commit(composing);
                return true;
            }

            @Override
            public boolean commitText(CharSequence text, int newCursorPosition) {
                commit(text.toString());
                return true;
            }

            @Override
            public boolean deleteSurroundingText(int before, int after) {
                send(2, "", before, after);
                return true;
            }

            @Override
            public boolean deleteSurroundingTextInCodePoints(int before, int after) {
                send(3, "", before, after);
                return true;
            }

            /** The action key submits, as Enter does. */
            @Override
            public boolean performEditorAction(int action) {
                commit("\n");
                return true;
            }
        };
    }

    /** Keys from a hardware keyboard, `adb shell input`, or a soft keyboard sending key events. */
    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_BACK:
                return true;
            case KeyEvent.KEYCODE_DEL:
                send(2, "", 1, 0);
                return true;
            case KeyEvent.KEYCODE_FORWARD_DEL:
                send(2, "", 0, 1);
                return true;
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
                commit("\n");
                return true;
            default:
                int character = event.getUnicodeChar();
                if (character == 0) return super.onKeyDown(keyCode, event);
                commit(new String(Character.toChars(character)));
                return true;
        }
    }

    /** Back with the picker's keyboard hidden closes the picker. */
    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (keyCode != KeyEvent.KEYCODE_BACK) return super.onKeyUp(keyCode, event);
        VektorActivity.closePicker();
        return true;
    }

    /** Back first hides the keyboard; the input keeps its focus, and a tap brings it back. */
    @Override
    public boolean onKeyPreIme(int keyCode, KeyEvent event) {
        WindowInsets insets = getRootWindowInsets();
        if (keyCode == KeyEvent.KEYCODE_BACK
                && event.getAction() == KeyEvent.ACTION_UP
                && insets != null
                && insets.isVisible(WindowInsets.Type.ime())) {
            send(5, "", 0, 0);
        }
        return false;
    }
}
