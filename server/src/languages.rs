//! Languages shown on the landing page and in the editor (port of `api/src/languages.ts`).
//! `pkg` is the Piston package to install, `runtime` the Piston language used to execute.
//! The data below is generated from the TypeScript source; `tests/fixtures/languages.json` checks it.

use std::collections::HashMap;
use std::sync::LazyLock;

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Group {
    Language,
    Framework,
}

/// Frameworks: `browser` runs in the visitor's browser, `server` answers requests through Piston.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Browser,
    Server,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LangFile {
    pub name: &'static str,
    pub content: &'static str,
}

/// One entry of LANGUAGES. Serializes like the TS object (optional keys left out when absent).
#[derive(Debug, Clone, Serialize)]
pub struct Language {
    pub id: &'static str,
    pub name: &'static str,
    pub group: Group,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<Kind>,
    /// The language a framework is written in, shown next to its name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<&'static str>,
    /// `""` runs in the browser; `custom:<name>` is built by piston-packages/<name>.sh.
    pub pkg: &'static str,
    pub runtime: &'static str,
    pub file: &'static str,
    /// Syntax highlighting mode used by the editor.
    pub mode: &'static str,
    pub template: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<LangFile>>,
}

struct Lang {
    id: &'static str,
    name: &'static str,
    pkg: &'static str,
    runtime: &'static str,
    file: &'static str,
    mode: &'static str,
    template: &'static str,
}

const PLAIN: &[Lang] = &[
    Lang { id: "c", name: "C", pkg: "gcc", runtime: "c", file: "main.c", mode: "cpp",
        template: r#"#include <stdio.h>

int main(void) {
    printf("Hello, Runverse!\n");
    return 0;
}
"# },
    Lang { id: "cpp", name: "C++", pkg: "gcc", runtime: "c++", file: "main.cpp", mode: "cpp",
        template: r#"#include <iostream>

int main() {
    std::cout << "Hello, Runverse!" << std::endl;
    return 0;
}
"# },
    Lang { id: "csharp", name: "C#", pkg: "custom:dotnet", runtime: "csharp", file: "Program.cs", mode: "csharp",
        template: r#"using System;

class Program {
    static void Main() {
        Console.WriteLine("Hello, Runverse!");
    }
}
"# },
    Lang { id: "java", name: "Java", pkg: "custom:java", runtime: "java", file: "Main.java", mode: "java",
        template: r#"public class Main {
    public static void main(String[] args) {
        System.out.println("Hello, Runverse!");
    }
}
"# },
    Lang { id: "python", name: "Python", pkg: "python", runtime: "python", file: "main.py", mode: "python",
        template: r#"import sys

# Type a name in the input box, or leave it empty.
name = sys.stdin.readline().strip() or "Runverse"
print(f"Hello, {name}!")
"# },
    Lang { id: "javascript", name: "JavaScript", pkg: "custom:node", runtime: "javascript", file: "main.js", mode: "javascript",
        template: r#"console.log("Hello, Runverse!");
"# },
    Lang { id: "typescript", name: "TypeScript", pkg: "typescript", runtime: "typescript", file: "main.ts", mode: "typescript",
        template: r#"const greet = (name: string): string => `Hello, ${name}!`;

console.log(greet("Runverse"));
"# },
    Lang { id: "go", name: "Go", pkg: "custom:go", runtime: "go", file: "main.go", mode: "go",
        template: r#"package main

import "fmt"

func main() {
	fmt.Println("Hello, Runverse!")
}
"# },
    Lang { id: "rust", name: "Rust", pkg: "rust", runtime: "rust", file: "main.rs", mode: "rust",
        template: r#"fn main() {
    println!("Hello, Runverse!");
}
"# },
    Lang { id: "php", name: "PHP", pkg: "php", runtime: "php", file: "main.php", mode: "php",
        template: r#"<?php

echo "Hello, Runverse!\n";
"# },
    Lang { id: "kotlin", name: "Kotlin", pkg: "kotlin", runtime: "kotlin", file: "main.kt", mode: "kotlin",
        template: r#"fun main() {
    println("Hello, Runverse!")
}
"# },
    Lang { id: "swift", name: "Swift", pkg: "swift", runtime: "swift", file: "main.swift", mode: "swift",
        template: r#"print("Hello, Runverse!")
"# },
    Lang { id: "ruby", name: "Ruby", pkg: "ruby", runtime: "ruby", file: "main.rb", mode: "ruby",
        template: r#"puts "Hello, Runverse!"
"# },
    Lang { id: "dart", name: "Dart", pkg: "dart", runtime: "dart", file: "main.dart", mode: "dart",
        template: r#"void main() {
  print("Hello, Runverse!");
}
"# },
    Lang { id: "lua", name: "Lua", pkg: "lua", runtime: "lua", file: "main.lua", mode: "lua",
        template: r#"print("Hello, Runverse!")
"# },
    Lang { id: "bash", name: "Bash", pkg: "bash", runtime: "bash", file: "main.sh", mode: "shell",
        template: r#"#!/bin/bash

echo "Hello, Runverse!"
"# },
    Lang { id: "r", name: "R", pkg: "rscript", runtime: "rscript", file: "main.r", mode: "r",
        template: r#"cat("Hello, Runverse!\n")
"# },
    Lang { id: "haskell", name: "Haskell", pkg: "haskell", runtime: "haskell", file: "main.hs", mode: "haskell",
        template: r#"main :: IO ()
main = putStrLn "Hello, Runverse!"
"# },
    Lang { id: "scala", name: "Scala", pkg: "scala", runtime: "scala", file: "main.scala", mode: "scala",
        template: r#"@main def hello(): Unit =
  println("Hello, Runverse!")
"# },
    Lang { id: "elixir", name: "Elixir", pkg: "elixir", runtime: "elixir", file: "main.exs", mode: "elixir",
        template: r#"IO.puts("Hello, Runverse!")
"# },
    Lang { id: "perl", name: "Perl", pkg: "perl", runtime: "perl", file: "main.pl", mode: "perl",
        template: r#"use strict;
use warnings;

print "Hello, Runverse!\n";
"# },
    Lang { id: "clojure", name: "Clojure", pkg: "clojure", runtime: "clojure", file: "main.clj", mode: "clojure",
        template: r#"(println "Hello, Runverse!")
"# },
    Lang { id: "zig", name: "Zig", pkg: "zig", runtime: "zig", file: "main.zig", mode: "zig",
        template: r#"const std = @import("std");

pub fn main() !void {
    try std.io.getStdOut().writer().print("Hello, Runverse!\n", .{});
}
"# },
    Lang { id: "sqlite", name: "SQLite", pkg: "sqlite3", runtime: "sqlite3", file: "main.sql", mode: "sql",
        template: r#"CREATE TABLE greetings (text TEXT);
INSERT INTO greetings VALUES ('Hello, Runverse!');
SELECT text FROM greetings;
"# },
];

/// HTML, CSS and JavaScript run in the visitor's browser, in a sandboxed preview frame.
const WEB_FILES: &[(&str, &str)] = &[
    ("index.html", r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>My page</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <h1>Hello, Runverse!</h1>
  <button id="btn">Click me</button>
  <script src="script.js"></script>
</body>
</html>
"#),
    ("style.css", r#"body {
  font-family: system-ui, sans-serif;
  display: grid;
  place-items: center;
  min-height: 90vh;
  background: #EDF0F4;
  color: #15233A;
}

button {
  padding: 10px 18px;
  border: 0;
  border-radius: 10px;
  background: #F2B630;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
"#),
    ("script.js", r#"let clicks = 0;

document.getElementById('btn').addEventListener('click', () => {
  clicks++;
  console.log(`Clicked ${clicks} time(s)`);
});
"#),
];

/// Every language, then HTML/CSS/JS, then the frameworks (the order of the TS array).
pub static LANGUAGES: LazyLock<Vec<Language>> = LazyLock::new(|| {
    let mut list: Vec<Language> = PLAIN
        .iter()
        .map(|l| Language {
            id: l.id,
            name: l.name,
            group: Group::Language,
            kind: None,
            base: None,
            pkg: l.pkg,
            runtime: l.runtime,
            file: l.file,
            mode: l.mode,
            template: l.template,
            files: None,
        })
        .collect();
    list.push(Language {
        id: "web",
        name: "HTML, CSS & JS",
        group: Group::Language,
        kind: None,
        base: None,
        pkg: "",
        runtime: "",
        file: "index.html",
        mode: "html",
        template: WEB_FILES[0].1,
        files: Some(WEB_FILES.iter().map(|&(name, content)| LangFile { name, content }).collect()),
    });
    list.extend(crate::frameworks::frameworks());
    list
});

static BY_ID: LazyLock<HashMap<&'static str, usize>> =
    LazyLock::new(|| LANGUAGES.iter().enumerate().map(|(i, l)| (l.id, i)).collect());

/// `byId.get(id)`.
pub fn by_id(id: &str) -> Option<&'static Language> {
    BY_ID.get(id).map(|&i| &LANGUAGES[i])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_as_the_typescript_source() {
        let want: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/languages.json")).unwrap();
        let got = serde_json::to_value(&*LANGUAGES).unwrap();
        assert_eq!(got, want);
    }

    #[test]
    fn lookup() {
        assert_eq!(by_id("python").unwrap().runtime, "python");
        assert_eq!(by_id("laravel").unwrap().kind, Some(Kind::Server));
        assert!(by_id("nope").is_none());
    }
}
