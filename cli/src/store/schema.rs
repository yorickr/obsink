diesel::table! {
    meta (key) {
        key -> Text,
        value -> Text,
    }
}

diesel::table! {
    files (file) {
        file -> Text,
        path -> Text,
        path_key -> Text,
        ftype -> Text,
        blob -> Nullable<Text>,
        deleted -> Bool,
        rev -> BigInt,
        last_hash -> Nullable<Text>,
        mtime_ms -> BigInt,
        size -> BigInt,
        synced_blob -> Nullable<Text>,
        blob_pending -> Bool,
    }
}

diesel::table! {
    docs (doc) {
        doc -> Text,
        state -> Binary,
        seq -> Nullable<BigInt>,
        acked -> Binary,
        snap_upto -> BigInt,
        dirty -> Bool,
    }
}

diesel::table! {
    pending (kind, file) {
        rowid -> BigInt,
        kind -> Text,
        file -> Text,
    }
}

diesel::table! {
    dirs (path) {
        path -> Text,
    }
}

diesel::table! {
    old_copies (path) {
        path -> Text,
    }
}

diesel::table! {
    conflicts (file) {
        rowid -> BigInt,
        file -> Text,
        other -> Text,
        orig_path -> Text,
    }
}
