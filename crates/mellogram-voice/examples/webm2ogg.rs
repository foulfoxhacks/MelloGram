//! `cargo run -p mellogram-voice --example webm2ogg -- in.webm out.ogg`
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let [_, input, output] = args.as_slice() else {
        eprintln!("usage: webm2ogg in.webm out.ogg");
        std::process::exit(2);
    };
    let webm = std::fs::read(input).unwrap_or_else(|e| panic!("{input}: {e}"));
    match mellogram_voice::webm_to_ogg(&webm) {
        Ok(note) => {
            std::fs::write(output, &note.ogg).unwrap_or_else(|e| panic!("{output}: {e}"));
            println!("{} bytes, {} s", note.ogg.len(), note.duration);
        }
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
